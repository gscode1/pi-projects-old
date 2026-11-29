// The register-before-run gate of 03 §2.1 step 1 (D35). The shell reads one line from fd 3, which the override's
// `stdio[3]` pipe has put there in place of the inherited agent socket (S15b). Only the exact line `go` lets the
// command run; EOF, a read error or any other line exits 125 first (S8d). The shell then closes fd 3, so the model's
// command never sees it.
export const GATE = 'IFS= read -r _pp_go <&3 && [ "$_pp_go" = go ] || exit 125; exec 3<&-; ';

/** Exit status of a shell whose gate was not opened (EOF or a wrong line). */
export const GATE_CLOSED_EXIT = 125;

/** What the package writes to the gate after projectd's `shell_start` ack. */
export const GATE_OPEN = "go\n";
