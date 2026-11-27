import io
import json
from functools import cache
from pathlib import Path, PurePosixPath
from shutil import copyfile
import subprocess
import sys
from tempfile import TemporaryDirectory
import zipfile


ROOT = Path(__file__).resolve().parent
PACKAGED_PATHS = ("manifest.json", "README.md", "docs", "assets", "web", "backend", "LICENSE")


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT.parent), *args])


def identity(package):
    manifest = json.loads(package.read("manifest.json"))
    return manifest["id"], manifest["version"]


def source_files(directory):
    for entry in PACKAGED_PATHS:
        source = directory / entry
        if source.is_file():
            yield source
        elif source.is_dir():
            yield from (path for path in source.rglob("*") if path.is_file())


def normalized(name, data):
    # A few retained archives were created from CRLF checkouts.
    if PurePosixPath(name).suffix in {".md", ".json"} or name == "LICENSE":
        return data.replace(b"\r\n", b"\n")
    return data


def verify_wangsu_generation():
    inputs = (
        "generate-wangsu.mjs",
        "wangsu-source-templates.json",
        "embed-documentation.mjs",
        "package-directories.mjs",
        "wangsu/README.md",
        "wangsu/docs/interface.md",
    )
    with TemporaryDirectory(prefix="verify-wangsu-") as directory:
        workspace = Path(directory)
        for name in inputs:
            target = workspace / name
            target.parent.mkdir(parents=True, exist_ok=True)
            copyfile(ROOT / name, target)

        subprocess.check_output(["node", "generate-wangsu.mjs"], cwd=workspace)
        subprocess.check_output(["node", "embed-documentation.mjs", "wangsu"], cwd=workspace)
        for name in ("wangsu/manifest.json", "wangsu/README.md", "wangsu/docs/interface.md"):
            generated = normalized(name, (workspace / name).read_bytes())
            committed = normalized(name, (ROOT / name).read_bytes())
            if generated != committed:
                raise ValueError(f"{name} 与再生结果不一致，请重新生成 Wangsu 清单和文档并更新插件包")


def current_packages():
    directories = subprocess.check_output(["node", str(ROOT / "package-directories.mjs")], text=True).splitlines()
    packages = {}
    expected = set()
    for name in directories:
        if name.startswith("official-payment-"):
            continue
        directory = ROOT / name
        archive = directory.with_suffix(".yingce-plugin")
        expected.add(archive)
        data = archive.read_bytes()
        with zipfile.ZipFile(io.BytesIO(data)) as package:
            release = identity(package)
            names = [entry.filename for entry in package.infolist() if not entry.is_dir()]
            source = {path.relative_to(directory).as_posix(): path for path in source_files(directory)}
            if len(names) != len(set(names)) or set(names) != set(source):
                raise ValueError(f"{archive.name} 的文件列表与正式源码不一致")
            for member, path in source.items():
                if normalized(member, package.read(member)) != normalized(member, path.read_bytes()):
                    raise ValueError(f"{archive.name} 内的 {member} 与正式源码不一致")
        if release in packages:
            raise ValueError(f"重复的请求插件发行版 {release}")
        packages[release] = data
    actual = {path for path in ROOT.glob("*.yingce-plugin") if not path.name.startswith("official-payment-")}
    if actual != expected:
        raise ValueError(f"存在没有正式源码的请求插件归档：{sorted(path.name for path in actual - expected)}")
    return packages


@cache
def historical_identity(blob):
    data = git("cat-file", "blob", blob)
    with zipfile.ZipFile(io.BytesIO(data)) as package:
        return identity(package)


def verify_history(current, refs):
    checked = set()
    for ref in refs:
        for row in git("ls-tree", "-r", "-z", ref, "--", "plugin-packages").split(b"\0"):
            if not row:
                continue
            metadata, name = row.decode().split("\t", 1)
            path = PurePosixPath(name)
            if path.parent != PurePosixPath("plugin-packages") or path.suffix != ".yingce-plugin" or path.name.startswith("official-payment-"):
                continue
            blob = metadata.split()[2]
            if blob in checked:
                continue
            checked.add(blob)
            release = historical_identity(blob)
            if release in current and current[release] != git("cat-file", "blob", blob):
                plugin, version = release
                raise ValueError(f"{plugin}@{version} 与 {ref} 中同版本的归档摘要不同，请提升插件版本")


if __name__ == "__main__":
    try:
        refs = git("tag", "--merged", "HEAD", "--list", "v*").decode().splitlines()
        verify_wangsu_generation()
        verify_history(current_packages(), [ref for ref in sys.argv[1:] if ref and ref != "0" * 40] + refs)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
