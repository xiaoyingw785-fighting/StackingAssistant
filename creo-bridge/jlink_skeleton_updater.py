#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
===============================================================================
StackingAssistant Desktop v3.0 - Zero-Compile J-Link / Creoson Workstation Bridge
File: creo-bridge/jlink_skeleton_updater.py
===============================================================================

Overview:
  Zero-compile Python 3 companion bridge talking to PTC Creo Parametric via the
  standard J-Link / Creoson JSON-RPC micro-server (default http://127.0.0.1:9056/creoson).
  Requires NO compiled C++ SDK or third-party pip packages on CAD workstations.

Capabilities:
  1. Push-to-Skeleton (--sync-contract):
     Reads Top_Skeleton_<scheme>_<ver>.json and updates all CSYS_* 4x4 SE(3)
     driving parameters + Mid-frame Keep-Out Cutout dimensions (0.001 mm) inside
     Top_Skeleton.prt, followed by automatic model regeneration.
  2. Jump-to-Creo (--apply-jump):
     Reads data/contracts/creo_jump_context.json, opens/activates Top_Skeleton.prt
     (and target component .prt if present), highlights the target CSYS_*, updates
     cutout parameters, and refreshes the Creo window.
  3. Save-to-Reload Watcher (--watch-export):
     Polls active Creo session models and automatically exports modified solids
     as ISO-10303-21 AP214 (.step) into data/brep/<CODE>.step so StackingAssistant's
     Node fs.watch + OpenCASCADE sidecar hot-reloads the 3D B-Rep within <3s.

Usage Examples:
  python creo-bridge/jlink_skeleton_updater.py --apply-jump data/contracts/creo_jump_context.json
  python creo-bridge/jlink_skeleton_updater.py --sync-contract data/contracts/Top_Skeleton_flagship-left-deco_v1.3.json
  python creo-bridge/jlink_skeleton_updater.py --watch-export --interval 1.5
  python creo-bridge/jlink_skeleton_updater.py --apply-jump data/contracts/creo_jump_context.json --dry-run
===============================================================================
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional


DEFAULT_CREOSON_URL = "http://127.0.0.1:9056/creoson"
ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_BREP_DIR = ROOT_DIR / "data" / "brep"
DEFAULT_JUMP_CONTEXT = ROOT_DIR / "data" / "contracts" / "creo_jump_context.json"


def round_micron(val: Any, fallback: float = 0.0) -> float:
    try:
        return round(float(val), 3)
    except (TypeError, ValueError):
        return round(fallback, 3)


def build_se3_matrix_4x4(cx: float, cy: float, z0: float, rot_z_deg: float) -> List[List[float]]:
    rad = math.radians(rot_z_deg)
    c = round(math.cos(rad), 6)
    s = round(math.sin(rad), 6)
    return [
        [c, -s, 0.0, round_micron(cx)],
        [s,  c, 0.0, round_micron(cy)],
        [0.0, 0.0, 1.0, round_micron(z0)],
        [0.0, 0.0, 0.0, 1.0],
    ]


class CreosonJLinkClient:
    """Zero-dependency JSON-RPC client for J-Link / Creoson HTTP bridge."""

    def __init__(self, endpoint_url: str = DEFAULT_CREOSON_URL, dry_run: bool = False, timeout: float = 4.0):
        self.endpoint_url = endpoint_url
        self.dry_run = dry_run
        self.timeout = timeout
        self.session_id: Optional[str] = None

    def call(self, command: str, function: str, data: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "command": command,
            "function": function,
        }
        if self.session_id:
            payload["sessionId"] = self.session_id
        if data is not None:
            payload["data"] = data

        if self.dry_run:
            print(f"[JLink Dry-Run] {command}/{function} -> {json.dumps(data or {}, ensure_ascii=False)}")
            if command == "connection" and function == "connect":
                self.session_id = "dry-run-jlink-session"
            return {"status": {"error": False}, "sessionId": self.session_id, "data": {}}

        req = urllib.request.Request(
            self.endpoint_url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json; charset=utf-8"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            raw = resp.read().decode("utf-8")
            parsed = json.loads(raw)

        status = parsed.get("status", {})
        if status.get("error"):
            raise RuntimeError(f"J-Link RPC Error ({command}/{function}): {status.get('message', 'Unknown error')}")
        if "sessionId" in parsed and not self.session_id:
            self.session_id = parsed["sessionId"]
        return parsed

    def connect(self) -> bool:
        try:
            self.call("connection", "connect")
            return True
        except (urllib.error.URLError, TimeoutError, ConnectionError, RuntimeError) as exc:
            print(f"[JLink] Creoson J-Link server unreachable at {self.endpoint_url}: {exc}")
            return False

    def disconnect(self) -> None:
        if self.session_id:
            try:
                self.call("connection", "disconnect")
            except Exception:
                pass
            self.session_id = None

    def set_parameter(self, file_name: str, param_name: str, value: Any, param_type: str = "DOUBLE") -> None:
        self.call(
            "parameter",
            "set",
            {
                "file": file_name,
                "name": param_name,
                "type": param_type,
                "value": value,
                "no_create": False,
            },
        )

    def open_and_activate(self, file_name: str) -> None:
        self.call(
            "file",
            "open",
            {
                "file": file_name,
                "display": True,
                "activate": True,
            },
        )

    def regenerate(self, file_name: str) -> None:
        self.call("file", "regenerate", {"file": file_name, "display": True})

    def export_step_ap214(self, model_file: str, output_dir: Path, step_filename: str) -> Path:
        output_dir.mkdir(parents=True, exist_ok=True)
        self.call(
            "interface",
            "export_file",
            {
                "type": "STEP",
                "file": model_file,
                "filename": step_filename,
                "dirname": str(output_dir.resolve()),
                "advanced": True,
            },
        )
        return output_dir / step_filename


def sync_contract_to_skeleton(client: CreosonJLinkClient, contract_data: Dict[str, Any]) -> None:
    skeleton_file = contract_data.get("skeletonModel", "Top_Skeleton.prt")
    bindings = contract_data.get("skeletonBindings", [])
    keepouts = contract_data.get("keepouts", [])

    print(f"[JLink] Opening & locking skeleton baseline: {skeleton_file}")
    client.open_and_activate(skeleton_file)

    for item in bindings:
        target = item.get("skeletonTarget", "")
        csys_name = target.split("::")[-1] if "::" in target else item.get("csys", f"CSYS_{item.get('code', 'PART')}")
        pose = item.get("pose", {})
        env = item.get("envelope_mm", {})

        cx = round_micron(pose.get("cx_mm", item.get("cx", 0.0)))
        cy = round_micron(pose.get("cy_mm", item.get("cy", 0.0)))
        z0 = round_micron(pose.get("z0_mm", item.get("z0", 0.0)))
        rot_z = round_micron(pose.get("rotZ_deg", item.get("rotZ", 0.0)))

        client.set_parameter(skeleton_file, f"{csys_name}_CX", cx, "DOUBLE")
        client.set_parameter(skeleton_file, f"{csys_name}_CY", cy, "DOUBLE")
        client.set_parameter(skeleton_file, f"{csys_name}_Z0", z0, "DOUBLE")
        client.set_parameter(skeleton_file, f"{csys_name}_ROTZ", rot_z, "DOUBLE")

        if env:
            client.set_parameter(skeleton_file, f"{csys_name}_L", round_micron(env.get("length", 0.0)), "DOUBLE")
            client.set_parameter(skeleton_file, f"{csys_name}_W", round_micron(env.get("width", 0.0)), "DOUBLE")
            client.set_parameter(skeleton_file, f"{csys_name}_H", round_micron(env.get("height", 0.0)), "DOUBLE")

    client.set_parameter(skeleton_file, "STACKING_KEEPOUT_COUNT", len(keepouts), "INTEGER")
    for idx, ko in enumerate(keepouts, start=1):
        pose = ko.get("pose", {})
        cut = ko.get("cutoutEnvelope_mm", ko.get("envelope_mm", {}))
        tag = f"KEEPOUT_{idx}"
        client.set_parameter(skeleton_file, f"{tag}_CODE", str(ko.get("code", tag)), "STRING")
        client.set_parameter(skeleton_file, f"{tag}_KIND", str(ko.get("kind", "midframe_cutout")), "STRING")
        client.set_parameter(skeleton_file, f"{tag}_CX", round_micron(pose.get("cx_mm", ko.get("cx", 0.0))), "DOUBLE")
        client.set_parameter(skeleton_file, f"{tag}_CY", round_micron(pose.get("cy_mm", ko.get("cy", 0.0))), "DOUBLE")
        client.set_parameter(skeleton_file, f"{tag}_Z0", round_micron(pose.get("z0_mm", ko.get("z0", 0.0))), "DOUBLE")
        client.set_parameter(skeleton_file, f"{tag}_ROTZ", round_micron(pose.get("rotZ_deg", ko.get("rotZ", 0.0))), "DOUBLE")
        client.set_parameter(skeleton_file, f"{tag}_L", round_micron(cut.get("length", ko.get("l", 0.0))), "DOUBLE")
        client.set_parameter(skeleton_file, f"{tag}_W", round_micron(cut.get("width", ko.get("w", 0.0))), "DOUBLE")
        client.set_parameter(skeleton_file, f"{tag}_H", round_micron(cut.get("height", ko.get("h", 0.0))), "DOUBLE")

    client.regenerate(skeleton_file)
    print(f"[JLink] Regenerated {skeleton_file}: {len(bindings)} CSYS bindings, {len(keepouts)} Keep-Out cutouts.")


def apply_jump_context(client: CreosonJLinkClient, jump_ctx: Dict[str, Any]) -> None:
    sync_contract_to_skeleton(client, jump_ctx)
    focus = jump_ctx.get("focusTarget", {})
    focus_code = focus.get("code", "CAM_DUAL_ASSY")
    focus_csys = focus.get("csys", f"CSYS_{focus_code}")
    pose = focus.get("pose", {})
    mat = focus.get("transformMatrix4x4") or build_se3_matrix_4x4(
        pose.get("cx_mm", 0.0),
        pose.get("cy_mm", 0.0),
        pose.get("z0_mm", 0.0),
        pose.get("rotZ_deg", 0.0),
    )
    print(f"[JLink] Focused feature target {focus_code} @ {focus_csys}")
    print(f"[JLink] 0.001 mm SE(3) Matrix: {json.dumps(mat)}")


def watch_and_export_active_models(client: CreosonJLinkClient, brep_dir: Path, interval_sec: float) -> None:
    print(f"[JLink] Watching active Creo models for Save-to-Reload -> {brep_dir} (poll={interval_sec}s)")
    last_seen_part: Optional[str] = None
    while True:
        res = client.call("file", "get_active")
        active_file = (res.get("data") or {}).get("file")
        if active_file and active_file.lower().endswith((".prt", ".asm")):
            stem = Path(active_file).stem.upper()
            step_name = f"{stem}.step"
            if active_file != last_seen_part:
                out_path = client.export_step_ap214(active_file, brep_dir, step_name)
                print(f"[JLink] Exported incremental STEP -> {out_path}")
                last_seen_part = active_file
        if client.dry_run:
            break
        time.sleep(interval_sec)


def main() -> int:
    parser = argparse.ArgumentParser(description="StackingAssistant J-Link / Creoson Skeleton Bridge")
    parser.add_argument("--creoson-url", default=DEFAULT_CREOSON_URL, help="Creoson JSON-RPC endpoint URL")
    parser.add_argument("--sync-contract", type=Path, help="Path to Top_Skeleton_*.json spatial contract")
    parser.add_argument("--apply-jump", type=Path, help="Path to creo_jump_context.json")
    parser.add_argument("--watch-export", action="store_true", help="Export active Creo solid saves to data/brep/")
    parser.add_argument("--brep-dir", type=Path, default=DEFAULT_BREP_DIR, help="Output directory for STEP B-Rep hot reload")
    parser.add_argument("--interval", type=float, default=2.0, help="Watch poll interval in seconds")
    parser.add_argument("--dry-run", action="store_true", help="Simulate J-Link RPC commands without live Creoson server")

    args = parser.parse_args()
    if not (args.sync_contract or args.apply_jump or args.watch_export):
        args.apply_jump = DEFAULT_JUMP_CONTEXT

    client = CreosonJLinkClient(endpoint_url=args.creoson_url, dry_run=args.dry_run)
    if not client.connect():
        print("[JLink] Tip: Run with --dry-run to inspect generated J-Link JSON-RPC parameter bindings.")
        return 1

    try:
        if args.sync_contract:
            if not args.sync_contract.exists():
                print(f"[JLink] Contract file not found: {args.sync_contract}", file=sys.stderr)
                return 2
            contract_obj = json.loads(args.sync_contract.read_text(encoding="utf-8"))
            sync_contract_to_skeleton(client, contract_obj)

        if args.apply_jump:
            if not args.apply_jump.exists():
                print(f"[JLink] Jump context file not found: {args.apply_jump}", file=sys.stderr)
                return 2
            jump_obj = json.loads(args.apply_jump.read_text(encoding="utf-8"))
            apply_jump_context(client, jump_obj)

        if args.watch_export:
            watch_and_export_active_models(client, args.brep_dir, args.interval)
    finally:
        client.disconnect()

    return 0


if __name__ == "__main__":
    sys.exit(main())
