import {
  describeMilestoneProviderContract,
  describeStateProviderContract,
} from "#agent-data-tests/contract/state.ts";
import { modes, opener } from "#agent-data-tests/local-fixtures.ts";

for (const mode of modes) {
  describeStateProviderContract(mode.label, opener(mode, "state"));
  describeMilestoneProviderContract(mode.label, opener(mode, "milestones"));
}
