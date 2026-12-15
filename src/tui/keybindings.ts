/**
 * TUI editor keybindings. Kept out of interaction.ts so plain mode does
 * not pull pi-tui runtime code into its import path.
 */
import { getKeybindings } from '@earendil-works/pi-tui';

/**
 * Editor newline keys. Ctrl+Enter is the advertised binding; Ctrl-J and
 * Shift+Enter remain as fallbacks because legacy terminals send plain CR
 * for Ctrl+Enter and cannot distinguish it from Enter.
 */
export const TUI_NEWLINE_KEYS = ['shift+enter', 'ctrl+j', 'ctrl+enter'] as const;

export function installTuiKeybindings(): void {
  const kb = getKeybindings();
  kb.setUserBindings({ ...kb.getUserBindings(), 'tui.input.newLine': [...TUI_NEWLINE_KEYS] });
}
