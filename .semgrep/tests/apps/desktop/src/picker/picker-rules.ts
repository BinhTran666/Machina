// ruleid: machina-no-tauri-invoke-in-picker
import { invoke } from "@tauri-apps/api/core";

export function badPickerCall() {
  // ruleid: machina-no-tauri-invoke-in-picker
  return invoke("shell_info");
}

export function safePickerState(selector: string) {
  // ok: machina-no-tauri-invoke-in-picker
  return { selector };
}
