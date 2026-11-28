import { describeMemoryProviderContract } from "#agent-data-tests/contract/memory.ts";
import { modes, opener } from "#agent-data-tests/local-fixtures.ts";

for (const mode of modes) describeMemoryProviderContract(mode.label, opener(mode, "memory"));
