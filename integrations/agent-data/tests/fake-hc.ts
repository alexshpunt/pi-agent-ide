/** A shell script in place of `circus`: it names the machine and records each other call in HC_TEST_LOG. */
export const FAKE_HC = `#!/bin/sh
if [ "$1" = server ]; then echo '{"core":{"name":"workstation"}}'
else printf '%s\\n' "$*" >> "$HC_TEST_LOG"
fi
`;
