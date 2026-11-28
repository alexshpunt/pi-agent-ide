import {
  describeMilestoneProviderContract,
  describeStateProviderContract,
} from "#agent-data-tests/contract/state.ts";
import type { Opened } from "#agent-data-tests/contract/tasks.ts";
import { FakeBackend } from "#agent-data-tests/fake-backend.ts";
import type { MilestoneProvider, StateProvider } from "#agent-data/providers.ts";
import { createSupabaseProviders } from "#agent-data/supabase/provider.ts";

// The Supabase provider keeps the same contract as the local one, here over an in-memory backend
// with the database's compare-and-swap rules. The integration test runs it against Supabase itself.
function providers() {
  const backend = new FakeBackend();
  backend.open = true;
  return createSupabaseProviders({ backend });
}

const dispose = () => Promise.resolve();

describeStateProviderContract("Supabase provider", (): Promise<Opened<StateProvider>> =>
  Promise.resolve({ provider: providers().state, dispose }),
);
describeMilestoneProviderContract("Supabase provider", (): Promise<Opened<MilestoneProvider>> =>
  Promise.resolve({ provider: providers().milestones, dispose }),
);
