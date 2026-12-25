import { describeTaskProviderContract } from "#agent-data-tests/contract/tasks.ts";
import { modes, opener } from "#agent-data-tests/local-fixtures.ts";

for (const mode of modes) describeTaskProviderContract(mode.label, opener(mode, "tasks"));
