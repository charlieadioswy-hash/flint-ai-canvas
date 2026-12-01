#!/usr/bin/env python3
"""Read-only PostgreSQL preservation checks for development deployments.

Capture both snapshots while application writers are stopped:
  python3 scripts/development-verify-data.py snapshot --output before.json
  python3 scripts/development-verify-data.py snapshot --database isolated_copy \
    --reference before.json --output after.json
  python3 scripts/development-verify-data.py compare before.json after.json

Snapshots contain counts, digests, column metadata, and the complete migration
ledger. Business values and credentials never leave PostgreSQL. A referenced
snapshot retains a full digest and a digest projected onto each old table's old
columns, so added columns do not hide changes to existing data. New tables must
be empty except for explicitly verified migration backfills.
Run the deployed migrate-schema verify separately to validate schema identities.
"""

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


FORMAT = "yingce-development-pg-preservation-v1"
ALGORITHM = "md5-of-pk-ordered-row-md5-jsonb;jsonb-text-order-without-pk"
WORKSPACE_TABLES = {
    "team_canvases": "canvas_projects",
    "team_text_generations": "tasks",
    "team_assets": "assets",
    "team_asset_versions": "asset_versions",
    "team_asset_resources": "resources",
}
WORKSPACE_RETIRED = set(WORKSPACE_TABLES) | {"team_asset_references"}
STORY_SEGMENTS_VERSION = 136
STORY_SEGMENTS_NAME = "drama_story_segments"
STORY_SEGMENTS_CHECKSUM = "sha256:drama-story-segments-v1"
STORY_SEGMENTS_BACKFILL = "story_segments_136_"
STORY_SEGMENTS_BASELINE_VERSION = 116
STORY_QUEUE_TABLES = {"drama_jobs", "drama_segments"}
STORY_SEGMENTS_TABLES = STORY_QUEUE_TABLES | {"drama_productions", "drama_episodes"}

# Project the data part of migrateDramaStoryDefaults and retireQueuedDramaSegmentVideos.
# Keep unrelated columns in the digest, including timestamps on untouched rows.
STORY_SEGMENTS_BASELINE_SQL = r"""
SELECT $story_segments$
  WITH settings AS (
    SELECT 'drama_productions' AS relation, project_id AS id, field, raw
    FROM public.drama_productions p
    -- v117 added the initial and episode settings columns. The reference
    -- digest only includes columns already present in the baseline.
    CROSS JOIN LATERAL (VALUES ('settings_json', settings_json),
                               ('initial_settings_json', to_jsonb(p) ->> 'initial_settings_json')) AS setting(field, raw)
    UNION ALL
    SELECT 'drama_episodes', id, 'settings_json', to_jsonb(e) ->> 'settings_json'
    FROM public.drama_episodes e
    WHERE e.stage IN ('draft', 'queued')
      AND NOT EXISTS (SELECT 1 FROM public.drama_shots s WHERE s.episode_id = e.id)
  ), parsed AS (
    -- JSON retains RawMessage spellings such as 10.0 and 1e1. Shield escapes
    -- in the stored settings text that PostgreSQL cannot decode, then restore
    -- them when hashing. The marker is escaped in the input as well.
    SELECT relation, id, field, CASE WHEN raw IS JSON OBJECT THEN
      regexp_replace(replace(raw, chr(983040), chr(983040) || '0'),
        $unicode$((?<!\\)(?:\\\\)*)\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})$unicode$,
        '\1' || chr(983040) || '1\2', 'g')::json
    END AS doc
    FROM settings
  ), legacy AS (
    SELECT *, doc -> 'storyboard' AS board
    FROM parsed
    WHERE (doc -> 'storyboard' -> 'segmentMode')::text = '"fixed"'
      AND (doc -> 'storyboard' -> 'segmentSeconds')::text = '10'
      AND (doc -> 'storyboard' -> 'pacing')::text = '"rapid"'
  ), rewritten AS (
    -- Go marshals the two maps in key order and compacts nested RawMessages.
    SELECT relation, id, jsonb_object_agg(field,
      replace(regexp_replace(normalized.compact, chr(983040) || '1([0-9a-fA-F]{4})',
                             '\\u\1', 'g'), chr(983040) || '0', chr(983040))) AS fields
    FROM legacy
    CROSS JOIN LATERAL (
      SELECT json_object_agg(key, CASE key
        WHEN 'segmentMode' THEN '"story"'::json
        WHEN 'pacing' THEN '"five_seconds"'::json ELSE value
      END ORDER BY key COLLATE "C") AS board
      FROM (SELECT DISTINCT ON (key COLLATE "C") key, value
            FROM json_each(legacy.board) WITH ORDINALITY
            ORDER BY key COLLATE "C", ordinality DESC) AS entries
    ) AS storyboard
    CROSS JOIN LATERAL (
      SELECT json_object_agg(key, CASE WHEN key = 'storyboard' THEN storyboard.board ELSE value END
                             ORDER BY key COLLATE "C")::text AS settings
      FROM (SELECT DISTINCT ON (key COLLATE "C") key, value
            FROM json_each(legacy.doc) WITH ORDINALITY
            ORDER BY key COLLATE "C", ordinality DESC) AS entries
    ) AS root
    CROSS JOIN LATERAL (
      SELECT regexp_replace(
        replace(replace(replace(replace(replace(root.settings, '<', '\u003c'), '>', '\u003e'),
          '&', '\u0026'), chr(8232), '\u2028'), chr(8233), '\u2029'),
        $compact$("([^"\\]|\\.)*")|[ \t\r\n]+$compact$, '\1', 'g') AS compact
    ) AS normalized
    GROUP BY relation, id
  ), submitted AS (
    SELECT j.id FROM public.drama_jobs j JOIN public.tasks t
      ON j.task_id = t.id AND j.project_id = t.project_id
    WHERE j.kind = 'segment_video' AND j.status = 'queued' AND j.task_id <> ''
  ), rows AS (
    SELECT 'drama_productions' AS relation, t.project_id AS id,
           to_jsonb(t) || coalesce(r.fields, '{}'::jsonb) AS value, false AS stamped
    FROM public.drama_productions t
    LEFT JOIN rewritten r ON r.relation = 'drama_productions' AND r.id = t.project_id
    UNION ALL
    SELECT 'drama_episodes', t.id, to_jsonb(t) || coalesce(r.fields, '{}'::jsonb), false
    FROM public.drama_episodes t
    LEFT JOIN rewritten r ON r.relation = 'drama_episodes' AND r.id = t.id
    UNION ALL
    SELECT 'drama_jobs', t.id, CASE WHEN t.kind = 'segment_video' AND t.status = 'queued'
      THEN (to_jsonb(t) - 'updated_at') || CASE WHEN s.id IS NOT NULL
        THEN jsonb_build_object('status', 'running')
        ELSE jsonb_build_object('status', 'canceled', 'error', '已改为逐镜生成视频') END
      ELSE to_jsonb(t) END, t.kind = 'segment_video' AND t.status = 'queued'
    FROM public.drama_jobs t LEFT JOIN submitted s ON s.id = t.id
    UNION ALL
    SELECT 'drama_segments', t.id, CASE WHEN retire.queued
      THEN (to_jsonb(t) - 'updated_at') || jsonb_build_object(
        'video_status', CASE WHEN coalesce(t.video_resource_id, '') <> '' THEN 'stale' ELSE '' END,
        'video_error', '')
      ELSE to_jsonb(t) END, retire.queued
    FROM public.drama_segments t
    CROSS JOIN LATERAL (
      SELECT t.video_status = 'queued' AND NOT EXISTS (
        SELECT 1 FROM public.drama_jobs j LEFT JOIN submitted s ON s.id = j.id
        WHERE j.kind = 'segment_video' AND j.project_id = t.project_id AND j.shot_id = t.id
          AND (j.status = 'running' OR s.id IS NOT NULL)
      ) AS queued
    ) AS retire
  )
  SELECT jsonb_build_object('kind', 'backfill', 'table', '__STORY_PREFIX__' || n.relation,
    'count', count(rows.id),
    'hash', md5(coalesce(string_agg(md5(rows.value::text), '' ORDER BY rows.id), '')),
    'updatedIds', coalesce(jsonb_object_agg(md5(rows.id), true)
                           FILTER (WHERE rows.stamped), '{}'::jsonb))::text
  FROM (VALUES ('drama_productions'), ('drama_episodes'), ('drama_jobs'), ('drama_segments')) n(relation)
  LEFT JOIN rows USING (relation) GROUP BY n.relation;
$story_segments$
WHERE (SELECT max(version) FROM public.schema_migrations)
      BETWEEN __STORY_BASELINE_VERSION__ AND __STORY_VERSION__ - 1
\gexec
"""


class VerificationError(Exception):
    """An error whose message contains no business values or raw tool output."""


def dump_json(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"))


def fingerprint(value):
    return hashlib.sha256(dump_json(value).encode()).hexdigest()


def write_json(path, value):
    # O_EXCL and restrictive permissions preserve existing baselines, including
    # when another deployment creates the same output path concurrently.
    with open(path, "x", encoding="utf-8", opener=lambda name, flags: os.open(name, flags, 0o600)) as handle:
        json.dump(value, handle, ensure_ascii=True, sort_keys=True, indent=2)
        handle.write("\n")


def ledger_map(snapshot):
    rows = snapshot["ledgerRows"]
    digest = hashlib.sha256("\n".join(rows).encode()).hexdigest()
    if snapshot.get("ledgerSHA256") != digest:
        raise VerificationError("Snapshot ledger digest mismatch")
    result = {}
    for raw in rows:
        row = json.loads(raw)
        version = row["version"]
        if type(version) is not int or version <= 0 or version in result:
            raise VerificationError("Invalid or duplicate ledger version")
        if not all(isinstance(row.get(key), str) and row[key]
                   for key in ("name", "checksum", "applied_at")):
            raise VerificationError("Incomplete migration ledger record")
        result[version] = (row, raw)
    if list(result) != sorted(result):
        raise VerificationError("Migration ledger is not ordered by version")
    return result


def column_map(snapshot):
    result = {}
    for column in snapshot["columns"]:
        key = (column["table"], column["name"])
        if key in result:
            raise VerificationError("Duplicate column definition")
        result[key] = column
    return result


def validate_snapshot(value):
    if value.get("format") != FORMAT or value.get("algorithm") != ALGORITHM:
        raise VerificationError("Unsupported snapshot format or digest algorithm")
    tables = value["tables"]
    if not isinstance(tables, dict):
        raise VerificationError("Invalid snapshot table metadata")
    columns = column_map(value)
    for name, table in tables.items():
        if not isinstance(name, str) or type(table["count"]) is not int or table["count"] < 0:
            raise VerificationError("Invalid table name or count")
        if not isinstance(table["hash"], str) or not re.fullmatch(r"[0-9a-f]{32}", table["hash"]):
            raise VerificationError("Invalid table digest")
        for key in ("primaryKey", "hashColumns"):
            entries = table[key]
            if not isinstance(entries, list) or not all(isinstance(entry, str) for entry in entries) or len(entries) != len(set(entries)):
                raise VerificationError("Invalid primary key or hash column list")
        if set(table["hashColumns"]) != {column for relation, column in columns if relation == name}:
            raise VerificationError("Hash columns disagree with column metadata")
        if not set(table["primaryKey"]).issubset(table["hashColumns"]):
            raise VerificationError("Primary key column missing from table")
        reference_columns, reference_hash = table.get("referenceColumns"), table.get("referenceHash")
        if reference_columns is None:
            if reference_hash is not None:
                raise VerificationError("Reference digest has no column list")
        elif not isinstance(reference_columns, list) or not all(isinstance(column, str) for column in reference_columns) or len(reference_columns) != len(set(reference_columns)) or not isinstance(reference_hash, str) or not re.fullmatch(r"[0-9a-f]{32}", reference_hash):
            raise VerificationError("Invalid reference digest or column list")
    ledger_map(value)
    return value


def read_snapshot(path):
    return validate_snapshot(json.loads(Path(path).read_text(encoding="utf-8")))


def snapshot_sql(reference=None):
    # All discovery and hashing share one read-only repeatable-read transaction.
    # SQL format quotes identifiers and literals. The reference supplies schema
    # metadata and digests of affected row IDs.
    reference_columns = {} if reference is None else {
        name: table["hashColumns"] for name, table in reference["tables"].items()
    }
    encoded = dump_json(reference_columns).replace("'", "''")
    workspace_update = reference is not None and "team_canvases" in reference["tables"]
    projected_scopes = {
        "asset_versions": "NOT EXISTS (SELECT 1 FROM public.assets a WHERE a.id = t.asset_id AND left(a.user_id, 2) = 't:')",
        **{name: "left(coalesce(t.user_id, ''), 2) <> 't:'" for name in ("canvas_projects", "tasks", "assets", "resources")},
    } if workspace_update else {}
    scopes = dump_json(projected_scopes).replace("'", "''")
    story_baseline = STORY_SEGMENTS_BASELINE_SQL if reference is None else ""
    # Scope timestamp normalization to the baseline's updated rows. The after
    # snapshot also checks that v136 was recorded with the expected identity.
    story_updated_ids = {} if reference is None or STORY_SEGMENTS_VERSION in ledger_map(reference) else {
        name: backfill["updatedIds"]
        for name in STORY_QUEUE_TABLES
        if (backfill := reference.get("backfills", {}).get(STORY_SEGMENTS_BACKFILL + name))
        and backfill.get("updatedIds")
    }
    stamp_rows = dump_json(story_updated_ids).replace("'", "''")
    return r"""
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL standard_conforming_strings = on;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout = '10min';
SET LOCAL lock_timeout = '10s';
SELECT jsonb_build_object(
  'kind', 'metadata',
  'columns', coalesce(jsonb_agg(jsonb_build_object(
    'table', table_name, 'name', column_name, 'type', data_type,
    'udt', udt_name, 'maxLength', character_maximum_length,
    'nullable', is_nullable
  ) ORDER BY table_name, ordinal_position), '[]'::jsonb)
)::text
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name IN (
  SELECT c.relname FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
);
SELECT jsonb_build_object('kind','ledger','row',to_jsonb(t)::text)::text
FROM public.schema_migrations AS t ORDER BY version;
SELECT $backfill$
  SELECT jsonb_build_object('kind','backfill','table','model3d_requests',
    'count',count(*),
    'hash',md5(coalesce(string_agg(md5(jsonb_build_object(
      'user_id',user_id,'request_id',request_id,'task_id',task_id,
      'request_hash',request_hash,'created_at',created_at
    )::text), '' ORDER BY user_id, request_id), ''))
  )::text FROM public.model3d_submissions;
$backfill$ WHERE to_regclass('public.model3d_submissions') IS NOT NULL
\gexec
SELECT format($workspace$
  SELECT jsonb_build_object('kind','backfill','table',%L,'count',count(*),
    'hash',md5(coalesce(string_agg(md5(jsonb_build_array(%s)::text), '' ORDER BY t.id), ''))
  )::text FROM public.%I t %s;
$workspace$, 'workspace_133_' || destination, keys, relation, filter)
FROM (VALUES
  ('team_canvases', 'canvas_projects', 't.id, ''t:'' || t.team_id', ''),
  ('team_text_generations', 'tasks', 't.id, ''t:'' || t.team_id', ''),
  ('team_assets', 'assets', 't.id, ''t:'' || t.team_id', ''),
  ('team_asset_versions', 'asset_versions', 't.id, t.asset_id', ''),
  ('team_asset_resources', 'resources', 't.id, ''t:'' || t.team_id', '')
) AS before_migration(relation, destination, keys, filter)
WHERE to_regclass('public.team_canvases') IS NOT NULL
\gexec
SELECT $billing$
  SELECT jsonb_build_object('kind','backfill','table','workspace_133_billing_orders','count', count(*),
    'hash',md5(coalesce(string_agg(md5(
      (CASE WHEN g.id IS NOT NULL THEN to_jsonb(b) || jsonb_build_object('task_id',g.id) ELSE to_jsonb(b) END)::text
    ), '' ORDER BY b.id), ''))
  )::text FROM public.billing_orders b LEFT JOIN public.team_text_generations g ON g.billing_order_id = b.id;
$billing$ WHERE to_regclass('public.team_canvases') IS NOT NULL
\gexec
SELECT format($workspace$
  SELECT jsonb_build_object('kind','backfill','table',%L,'count',count(*),
    'hash',md5(coalesce(string_agg(md5(jsonb_build_array(%s)::text), '' ORDER BY t.id), ''))
  )::text FROM public.%I t WHERE %s;
$workspace$, 'workspace_133_' || relation, keys, relation, filter)
FROM (VALUES
  ('canvas_projects', 't.id, t.user_id', 'left(t.user_id, 2) = ''t:'''),
  ('tasks', 't.id, t.user_id', 'left(t.user_id, 2) = ''t:'''),
  ('assets', 't.id, t.user_id', 'left(t.user_id, 2) = ''t:'''),
  ('asset_versions', 't.id, t.asset_id', 'EXISTS (SELECT 1 FROM public.assets a WHERE a.id = t.asset_id AND left(a.user_id, 2) = ''t:'')'),
  ('resources', 't.id, t.user_id', 'left(t.user_id, 2) = ''t:''')
) AS after_migration(relation, keys, filter)
WHERE '__SCOPES__'::jsonb ? relation AND to_regclass('public.team_canvases') IS NULL
\gexec
__STORY_BASELINE__
WITH relations AS (
  SELECT c.oid, n.nspname, c.relname,
    coalesce((SELECT array_agg(a.attname::text ORDER BY a.attnum)
      FROM pg_attribute AS a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
      ARRAY[]::text[]) AS columns,
    ('__REFERENCE__'::jsonb ? c.relname) AS has_reference,
    CASE WHEN to_regclass('public.team_canvases') IS NULL THEN ('__SCOPES__'::jsonb ->> c.relname) END AS reference_filter,
    CASE WHEN EXISTS (SELECT 1 FROM public.schema_migrations
                      WHERE version = __STORY_VERSION__ AND name = '__STORY_NAME__'
                        AND checksum = '__STORY_CHECKSUM__')
         THEN '__STORY_STAMP_ROWS__'::jsonb -> c.relname END AS story_stamps,
    ARRAY(SELECT jsonb_array_elements_text('__REFERENCE__'::jsonb -> c.relname)) AS reference_columns,
    (SELECT string_agg(format('t.%I', a.attname), ', ' ORDER BY k.ordinality)
      FROM pg_index AS i
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ordinality)
      JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indrelid = c.oid AND i.indisprimary) AS pk_order,
    coalesce((SELECT jsonb_agg(a.attname ORDER BY k.ordinality)
      FROM pg_index AS i
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ordinality)
      JOIN pg_attribute AS a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indrelid = c.oid AND i.indisprimary), '[]'::jsonb) AS pk
  FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND c.relname <> 'schema_migrations'
), projected AS (
  SELECT *, format('(to_jsonb(t) - %L::text[])',
    ARRAY(SELECT unnest(columns) EXCEPT SELECT unnest(reference_columns))) AS reference_expression
  FROM relations
)
SELECT format($snapshot$
  SELECT jsonb_build_object(
    'kind','table','table',%L,'count',count(*),
    'hash',md5(coalesce(string_agg(md5(to_jsonb(t)::text), '' ORDER BY %s), '')),
    'primaryKey',%L::jsonb,'hashColumns',%L::jsonb,
    'referenceHash',%s,'referenceColumns',%L::jsonb
  )::text FROM %I.%I AS t;
$snapshot$,
  relname, coalesce(pk_order, 'to_jsonb(t)::text COLLATE "C"'),
  pk::text, to_jsonb(columns)::text,
  CASE WHEN has_reference THEN format(
    'md5(coalesce(string_agg(md5(%s::text), '''' ORDER BY %s) FILTER (WHERE %s), ''''))',
    CASE WHEN story_stamps IS NULL THEN reference_expression ELSE format(
      '(%s - CASE WHEN %L::jsonb ? md5(t.id) AND t.updated_at IS NOT NULL
                  THEN ARRAY[''updated_at''] ELSE ARRAY[]::text[] END)', reference_expression, story_stamps)
    END, coalesce(pk_order, reference_expression || '::text COLLATE "C"'), coalesce(reference_filter, 'true')
  ) ELSE 'NULL' END,
  CASE WHEN has_reference THEN to_jsonb(reference_columns)::text ELSE NULL END,
  nspname, relname
)
FROM projected ORDER BY relname
\gexec
COMMIT;
""".replace("__STORY_BASELINE__", story_baseline).replace(
        "__STORY_PREFIX__", STORY_SEGMENTS_BACKFILL
    ).replace("__STORY_BASELINE_VERSION__", str(STORY_SEGMENTS_BASELINE_VERSION)).replace(
        "__STORY_VERSION__", str(STORY_SEGMENTS_VERSION)
    ).replace("__STORY_NAME__", STORY_SEGMENTS_NAME).replace(
        "__STORY_CHECKSUM__", STORY_SEGMENTS_CHECKSUM
    ).replace("__STORY_STAMP_ROWS__", stamp_rows).replace("__REFERENCE__", encoded).replace("__SCOPES__", scopes)


def collect_snapshot(args):
    if args.output.exists():
        raise VerificationError("Output already exists; baseline was not overwritten")
    reference = read_snapshot(args.reference) if args.reference else None
    command = [
        "docker", "exec", "-i", args.container, "sh", "-c",
        'exec psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "${1:-$POSTGRES_DB}" -At',
        "development-verify-data", args.database or "",
    ]
    try:
        result = subprocess.run(command, input=snapshot_sql(reference), text=True,
                                capture_output=True, timeout=1800, check=False)
    except subprocess.TimeoutExpired as error:
        raise VerificationError("PostgreSQL snapshot exceeded 1800 seconds") from error
    if result.returncode:
        raise VerificationError("PostgreSQL snapshot failed (exit %d); raw stderr withheld" % result.returncode)
    tables, ledger, metadata, backfills = {}, [], None, {}
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        item = json.loads(line)
        if item.get("kind") == "metadata":
            if metadata is not None:
                raise VerificationError("Duplicate PostgreSQL metadata")
            metadata = item["columns"]
        elif item.get("kind") == "ledger":
            ledger.append(item["row"])
        elif item.get("kind") == "backfill":
            name = item.pop("table")
            item.pop("kind")
            if name in backfills:
                raise VerificationError("Duplicate backfill in snapshot")
            backfills[name] = item
        elif item.get("kind") == "table":
            name = item.pop("table")
            item.pop("kind")
            if name in tables:
                raise VerificationError("Duplicate table in snapshot")
            tables[name] = item
        else:
            raise VerificationError("Unexpected PostgreSQL result type")
    if metadata is None:
        raise VerificationError("Incomplete PostgreSQL snapshot")
    value = {
        "format": FORMAT, "algorithm": ALGORITHM,
        "capturedAtUTC": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "tables": tables, "columns": metadata, "backfills": backfills,
        "referenceSnapshotSHA256": fingerprint(reference) if reference is not None else None,
        # Keep the complete PostgreSQL JSONB text for each ledger row, not just
        # names/checksums. AppliedAt and any future ledger columns must survive.
        "ledgerRows": ledger,
        "ledgerSHA256": hashlib.sha256("\n".join(ledger).encode()).hexdigest(),
    }
    validate_snapshot(value)
    write_json(args.output, value)
    return {"check": "snapshot", "passed": True, "output": str(args.output),
            "businessTableCount": len(tables), "businessRowCount": sum(t["count"] for t in tables.values()),
            "schemaVersion": max(ledger_map(value), default=0),
            "ledgerSHA256": value["ledgerSHA256"],
            "referenceSnapshotSHA256": value["referenceSnapshotSHA256"]}


def compare_values(before, after):
    validate_snapshot(before)
    validate_snapshot(after)
    problems = []
    old_ledger, new_ledger = ledger_map(before), ledger_map(after)
    old_version, new_version = max(old_ledger, default=0), max(new_ledger, default=0)
    for label, ledger in (("before", old_ledger), ("after", new_ledger)):
        if set(ledger) != set(range(1, max(ledger, default=0) + 1)):
            problems.append(label + " ledger versions must be continuous from 1")
    changed_ledger = [version for version in sorted(old_ledger)
                      if version not in new_ledger or old_ledger[version][1] != new_ledger[version][1]]
    if changed_ledger:
        problems.append("Existing ledger records changed or disappeared: %s" % changed_ledger)
    added_versions = sorted(new_ledger.keys() - old_ledger.keys())
    if added_versions != list(range(old_version + 1, new_version + 1)) or new_version < old_version:
        problems.append("New ledger versions must extend the old ledger consecutively")
    reference_matches = after.get("referenceSnapshotSHA256") == fingerprint(before)
    if after.get("referenceSnapshotSHA256") is not None and not reference_matches:
        problems.append("After snapshot references a different baseline")

    old_tables, new_tables = before["tables"], after["tables"]
    removed_tables = sorted(old_tables.keys() - new_tables.keys())
    added_tables = sorted(new_tables.keys() - old_tables.keys())
    migration = new_ledger.get(133, ({}, ""))[0]
    workspace_update = (133 in added_versions and migration.get("name") == "shared_workspace_content"
                        and migration.get("checksum") == "sha256:shared-workspace-content-v108"
                        and WORKSPACE_RETIRED.issubset(removed_tables) and reference_matches)
    story_migration = new_ledger.get(STORY_SEGMENTS_VERSION, ({}, ""))[0]
    story_update = (STORY_SEGMENTS_VERSION in added_versions and old_version >= STORY_SEGMENTS_BASELINE_VERSION
                    and story_migration.get("name") == STORY_SEGMENTS_NAME
                    and story_migration.get("checksum") == STORY_SEGMENTS_CHECKSUM)
    if story_update and not reference_matches:
        problems.append("Schema 136 verification requires snapshot --reference BEFORE")
    unexplained_removals = set(removed_tables) - (WORKSPACE_RETIRED if workspace_update else set())
    if unexplained_removals:
        problems.append("Old business tables disappeared: %s" % sorted(unexplained_removals))
    workspace_imports = {}
    if workspace_update:
        for legacy, target in WORKSPACE_TABLES.items():
            key = "workspace_133_" + target
            expected = before.get("backfills", {}).get(key)
            actual = after.get("backfills", {}).get(key)
            if not expected or expected["count"] != old_tables[legacy]["count"] or expected != actual:
                problems.append("Workspace migration identity/count mismatch: " + target)
            else:
                workspace_imports[target] = expected["count"]
    changed_tables = []
    for name in sorted(old_tables.keys() & new_tables.keys()):
        old, new = old_tables[name], new_tables[name]
        if reference_matches:
            if new.get("referenceColumns") != old["hashColumns"]:
                problems.append("Reference hash must cover every old column in table: " + name)
                continue
            comparable_hash = new.get("referenceHash")
        elif set(old["hashColumns"]) == set(new["hashColumns"]):
            comparable_hash = new["hash"]
        else:
            problems.append("Changed table columns require snapshot --reference BEFORE: " + name)
            continue
        expected_count, expected_hash = old["count"] + workspace_imports.get(name, 0), old["hash"]
        if workspace_update and name == "billing_orders":
            expected = before.get("backfills", {}).get("workspace_133_billing_orders", {})
            expected_hash = expected.get("hash")
        if story_update and name in STORY_SEGMENTS_TABLES:
            expected = before.get("backfills", {}).get(STORY_SEGMENTS_BACKFILL + name, {})
            if expected.get("count") != old["count"]:
                problems.append("Missing or incomplete schema 136 projection: " + name)
                continue
            expected_hash = expected.get("hash")
        if expected_count != new["count"] or expected_hash != comparable_hash or old["primaryKey"] != new["primaryKey"]:
            changed_tables.append(name)
    if changed_tables:
        problems.append("Old table count, data digest, or primary key changed: %s" % changed_tables)
    verified_backfills = []
    for name in added_tables:
        if name == "model3d_requests":
            expected = before.get("backfills", {}).get(name, {})
            added = new_tables[name]
            migration = new_ledger.get(78, ({}, ""))[0]
            if (78 in added_versions and migration.get("name") == "model3d_requests"
                    and migration.get("checksum") == "sha256:model3d-requests-v78-20261030"
                    and expected.get("count") == old_tables.get("model3d_submissions", {}).get("count") == added["count"]
                    and expected.get("hash") == added["hash"]
                    and added["primaryKey"] == ["user_id", "request_id"]
                    and set(added["hashColumns"]) == {"user_id", "request_id", "task_id", "request_hash", "created_at"}):
                verified_backfills.append(name)
            else:
                problems.append("3D request backfill differs from original submission identities")
            continue
        if new_tables[name]["count"] != 0:
            problems.append("New business table must be empty: " + name)

    old_columns, new_columns = column_map(before), column_map(after)
    removed_columns = sorted(old_columns.keys() - new_columns.keys())
    unexplained_columns = [key for key in removed_columns if not workspace_update or key[0] not in WORKSPACE_RETIRED]
    if unexplained_columns:
        problems.append("Old columns disappeared: %s" % unexplained_columns)
    changed_columns = [
        {"table": key[0], "column": key[1], "before": old_columns[key], "after": new_columns[key]}
        for key in sorted(old_columns.keys() & new_columns.keys()) if old_columns[key] != new_columns[key]
    ]
    return {
        "check": "development_database_preservation", "passed": not problems,
        "schemaBefore": old_version, "schemaAfter": new_version,
        "oldBusinessTableCount": len(old_tables),
        "oldBusinessRowCount": sum(t["count"] for t in old_tables.values()),
        "oldLedgerRecordsUnchanged": not changed_ledger,
        "newLedgerVersions": added_versions, "changedOldTables": changed_tables,
        "verifiedBackfills": verified_backfills,
        "ddlChanges": {
            "newTables": added_tables, "removedTables": removed_tables,
            "newColumns": [{"table": key[0], "column": key[1]} for key in sorted(new_columns.keys() - old_columns.keys())],
            "removedColumns": [{"table": key[0], "column": key[1]} for key in removed_columns],
            "changedColumns": changed_columns,
        },
        "schemaIdentityCheck": "Run the deployed migrate-schema verify separately",
        "problems": problems,
    }


def compare_snapshots(args):
    result = compare_values(read_snapshot(args.before), read_snapshot(args.after))
    if args.output:
        write_json(args.output, result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    subcommands = parser.add_subparsers(dest="command", required=True)
    snapshot = subcommands.add_parser("snapshot", help="capture read-only counts/digests and schema metadata")
    snapshot.add_argument("--database", help="isolated database name; defaults to the container's POSTGRES_DB")
    snapshot.add_argument("--container", default="flint-ai-canvas-postgres-1")
    snapshot.add_argument("--reference", type=Path, help="before snapshot whose old columns get a separate comparison digest")
    snapshot.add_argument("--output", required=True, type=Path, help="new snapshot JSON; existing files are never overwritten")
    compare = subcommands.add_parser("compare", help="verify preserved old data and append-only migration ledger")
    compare.add_argument("before", type=Path)
    compare.add_argument("after", type=Path)
    compare.add_argument("--output", type=Path, help="optional new report JSON; existing files are never overwritten")
    args = parser.parse_args()
    try:
        result = collect_snapshot(args) if args.command == "snapshot" else compare_snapshots(args)
    except VerificationError as error:
        print(dump_json({"passed": False, "error": str(error)}), file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        print(dump_json({"passed": False, "error": "Verification input or command failed (%s); raw details withheld" % type(error).__name__}), file=sys.stderr)
        return 1
    print(dump_json(result))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    sys.exit(main())
