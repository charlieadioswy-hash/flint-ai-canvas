import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("verify_data", Path(__file__).with_name("development-verify-data.py"))
verify = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify)


def snapshots():
    columns = ["user_id", "request_id", "task_id", "request_hash", "created_at"]
    before = {
        "format": verify.FORMAT, "algorithm": verify.ALGORITHM,
        "tables": {"model3d_submissions": {"count": 2, "hash": "a" * 32, "primaryKey": ["task_id"], "hashColumns": columns}},
        "columns": [{"table": "model3d_submissions", "name": name} for name in columns],
        "ledgerRows": [json.dumps({"version": n, "name": "prior", "checksum": "prior", "applied_at": "2026-10-30"}) for n in range(1, 78)],
        "backfills": {"model3d_requests": {"count": 2, "hash": "b" * 32}},
    }
    before["ledgerSHA256"] = hashlib.sha256("\n".join(before["ledgerRows"]).encode()).hexdigest()
    after = copy.deepcopy(before)
    after["ledgerRows"].append(json.dumps({"version": 78, "name": "model3d_requests", "checksum": "sha256:model3d-requests-v78-20261030", "applied_at": "2026-10-31"}))
    after["ledgerSHA256"] = hashlib.sha256("\n".join(after["ledgerRows"]).encode()).hexdigest()
    after["tables"]["model3d_requests"] = {"count": 2, "hash": "b" * 32, "primaryKey": ["user_id", "request_id"], "hashColumns": columns}
    after["columns"] += [{"table": "model3d_requests", "name": name} for name in columns]
    return before, after


class BackfillVerificationTest(unittest.TestCase):
    def test_exact_backfill_passes(self):
        before, after = snapshots()
        result = verify.compare_values(before, after)
        self.assertTrue(result["passed"], result["problems"])
        self.assertEqual(result["verifiedBackfills"], ["model3d_requests"])

    def test_missing_extra_changed_or_empty_backfill_fails(self):
        for changes in ({"count": 1}, {"count": 3}, {"count": 0}, {"hash": "c" * 32}, {"primaryKey": ["task_id"]}):
            with self.subTest(changes=changes):
                before, after = snapshots()
                after["tables"]["model3d_requests"].update(changes)
                self.assertFalse(verify.compare_values(before, after)["passed"])

    def test_missing_source_digest_and_wrong_migration_fail(self):
        before, after = snapshots()
        before.pop("backfills")
        self.assertFalse(verify.compare_values(before, after)["passed"])
        before, after = snapshots()
        row = json.loads(after["ledgerRows"][-1])
        row["checksum"] = "different"
        after["ledgerRows"][-1] = json.dumps(row)
        after["ledgerSHA256"] = hashlib.sha256("\n".join(after["ledgerRows"]).encode()).hexdigest()
        self.assertFalse(verify.compare_values(before, after)["passed"])

    def test_old_data_and_unknown_populated_tables_still_fail(self):
        before, after = snapshots()
        after["tables"]["model3d_submissions"]["hash"] = "d" * 32
        self.assertFalse(verify.compare_values(before, after)["passed"])
        before, after = snapshots()
        after["tables"]["unexpected"] = {"count": 1, "hash": "e" * 32, "primaryKey": ["id"], "hashColumns": ["id"]}
        after["columns"].append({"table": "unexpected", "name": "id"})
        self.assertFalse(verify.compare_values(before, after)["passed"])


def story_segment_snapshots(start_version=135):
    def table(count, digest, pk="id"):
        return {"count": count, "hash": digest * 32, "primaryKey": [pk], "hashColumns": [pk, "updated_at", "payload"]}

    tables = {
        "drama_productions": table(2, "a", "project_id"),
        "drama_episodes": table(5, "b"),
        "drama_jobs": table(8, "c"),
        "drama_segments": table(6, "d"),
        "drama_shots": table(7, "e"),
        "tasks": table(10, "f"),
    }
    before = {
        "format": verify.FORMAT, "algorithm": verify.ALGORITHM, "tables": tables,
        "columns": [{"table": name, "name": column}
                    for name, value in tables.items() for column in value["hashColumns"]],
        "ledgerRows": [json.dumps({"version": n, "name": "prior", "checksum": "prior", "applied_at": "before"})
                       for n in range(1, start_version + 1)],
        "backfills": {
            "story_segments_136_" + name: {"count": tables[name]["count"], "hash": str(n) * 32, "updatedIds": {}}
            for n, name in enumerate(("drama_productions", "drama_episodes", "drama_jobs", "drama_segments"), 1)
        },
    }
    before["ledgerSHA256"] = hashlib.sha256("\n".join(before["ledgerRows"]).encode()).hexdigest()
    after = copy.deepcopy(before)
    after.pop("backfills")
    after["referenceSnapshotSHA256"] = verify.fingerprint(before)
    after["ledgerRows"].extend(
        json.dumps({"version": n, "name": "intermediate", "checksum": "intermediate", "applied_at": "after"})
        for n in range(start_version + 1, 136)
    )
    after["ledgerRows"].append(json.dumps({
        "version": 136, "name": "drama_story_segments", "checksum": "sha256:drama-story-segments-v1", "applied_at": "after",
    }))
    after["ledgerSHA256"] = hashlib.sha256("\n".join(after["ledgerRows"]).encode()).hexdigest()
    for name, new in after["tables"].items():
        projection = before["backfills"].get("story_segments_136_" + name)
        new["referenceColumns"] = new["hashColumns"].copy()
        new["referenceHash"] = projection["hash"] if projection else new["hash"]
        if projection:
            new["hash"] = "0" * 32
    after["tables"]["drama_episodes"]["hashColumns"].append("storyboard_draft_json")
    after["columns"].append({"table": "drama_episodes", "name": "storyboard_draft_json"})
    return before, after


class StorySegmentVerificationTest(unittest.TestCase):
    def test_exact_story_segment_projection_passes(self):
        before, after = story_segment_snapshots()
        result = verify.compare_values(before, after)
        self.assertTrue(result["passed"], result["problems"])
        self.assertEqual(result["newLedgerVersions"], [136])

    def test_cross_version_story_segment_projection(self):
        before, after = story_segment_snapshots(start_version=116)
        result = verify.compare_values(before, after)
        self.assertTrue(result["passed"], result["problems"])
        self.assertEqual(result["newLedgerVersions"], list(range(117, 137)))

    def test_missing_projection_or_reference_fails(self):
        before, after = story_segment_snapshots()
        before["backfills"].pop("story_segments_136_drama_jobs")
        after["referenceSnapshotSHA256"] = verify.fingerprint(before)
        self.assertIn("Missing or incomplete schema 136 projection: drama_jobs",
                      verify.compare_values(before, after)["problems"])
        before, after = story_segment_snapshots()
        after.pop("referenceSnapshotSHA256")
        self.assertFalse(verify.compare_values(before, after)["passed"])

    def test_unexpected_digest_count_or_primary_key_still_fails(self):
        for name, changes in (
            ("drama_productions", {"referenceHash": "0" * 32}),
            ("drama_jobs", {"count": 7}),
            ("drama_segments", {"primaryKey": ["payload"]}),
            ("drama_shots", {"referenceHash": "0" * 32}),
            ("tasks", {"referenceHash": "0" * 32}),
        ):
            with self.subTest(table=name, changes=changes):
                before, after = story_segment_snapshots()
                after["tables"][name].update(changes)
                result = verify.compare_values(before, after)
                self.assertFalse(result["passed"])
                self.assertIn(name, result["changedOldTables"])

    def test_projection_requires_new_migration_with_known_identity(self):
        for changes in ({"checksum": "different"}, {"name": "different"}, {"version": 137}):
            with self.subTest(changes=changes):
                before, after = story_segment_snapshots()
                row = json.loads(after["ledgerRows"][-1])
                after["ledgerRows"][-1] = json.dumps(row | changes)
                after["ledgerSHA256"] = hashlib.sha256("\n".join(after["ledgerRows"]).encode()).hexdigest()
                self.assertIn("drama_jobs", verify.compare_values(before, after)["changedOldTables"])
        before, after = story_segment_snapshots()
        before["ledgerRows"] = after["ledgerRows"].copy()
        before["ledgerSHA256"] = after["ledgerSHA256"]
        after["referenceSnapshotSHA256"] = verify.fingerprint(before)
        self.assertIn("drama_jobs", verify.compare_values(before, after)["changedOldTables"])


if __name__ == "__main__":
    unittest.main()
