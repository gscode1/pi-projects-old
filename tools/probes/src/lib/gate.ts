// The register-before-run gate prefix of 03 §2.1 step 1 (D35). On EOF, a read failure or any other line the shell
// exits 125 before the command runs; on "go" it closes fd 3 and runs the command.
export const GATE = 'IFS= read -r _pp_go <&3 && [ "$_pp_go" = go ] || exit 125; exec 3<&-; ';
