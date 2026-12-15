"""Offline comparison of two build artifacts; no deployment authorization."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

ACTION = "1d058e6f0c0fe487fefccecde1c3c87ad0375b4c"
IMAGE = "solanafoundation/solana-verifiable-build@sha256:f6b78c98ddb1774af9cf1b5ca00ccff4dac002eded106b4d44560c2c6be4188d"

def require(condition, message):
    if not condition:
        raise ValueError(message)

def inspect(directory):
    raw = (directory / "program.so").read_bytes()
    require(raw.startswith(b"\x7fELF"), "Expected ELF artifact")
    return {"sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw)}

def common():
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    require(commit == os.environ["GITHUB_SHA"], "Checkout mismatch")
    return {"repository": os.environ["GITHUB_REPOSITORY"], "commit": commit,
            "runId": os.environ["GITHUB_RUN_ID"], "runAttempt": os.environ["GITHUB_RUN_ATTEMPT"],
            "actionsCommit": ACTION, "configuredBaseImage": IMAGE,
            "solanaVerifyVersion": "0.4.15", "library": "draft_hello",
            "extraArgs": "--arch v3"}

def write(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")

def record(directory):
    replica = os.environ["REPLICA"]
    require(replica in ("a", "b"), "Unexpected replica")
    write(directory / "metadata.json", {**common(), "replica": replica, **inspect(directory)})

def compare(a, b, output):
    expected = common()
    entries = []
    for replica, directory in [("a", a), ("b", b)]:
        metadata = json.loads((directory / "metadata.json").read_text())
        require(metadata == {**expected, "replica": replica, **inspect(directory)}, "Build metadata or bytes mismatch")
        entries.append(metadata)
    require((a / "program.so").read_bytes() == (b / "program.so").read_bytes(), "Builds differ byte-for-byte")
    digest = entries[0]["sha256"]
    write(output, {"schema": "clawd/two-build-evidence/v1", **expected,
                   "replicas": entries, "sha256": digest, "byteForByteMatch": True,
                   "scope": "two separate hosted runner jobs, same configured build environment",
                   "independentReviewerApproved": False, "universalReproducibilityProven": False,
                   "proofToExecutableRefinement": False, "chainIdentityVerified": False,
                   "axiomCertified": False, "hadesCertified": False, "executionAuthorized": False})
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        out.write("sha256=" + digest + "\n")

if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "record":
        record(Path(sys.argv[2]))
    elif len(sys.argv) == 5 and sys.argv[1] == "compare":
        compare(*map(Path, sys.argv[2:]))
    else:
        raise SystemExit("record DIR | compare A B OUTPUT")
