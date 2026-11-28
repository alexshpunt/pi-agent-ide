import type {
  AgentDataProviders,
  MemoryProvider,
  MilestoneProvider,
  StateProvider,
  TaskProvider,
} from "#agent-data/providers.ts";
import { LocalMemoryProvider } from "./memory.ts";
import { LocalMilestoneProvider, LocalStateProvider } from "./state.ts";
import { LocalStore, type LocalStoreOptions } from "./store.ts";
import { LocalTaskProvider } from "./tasks.ts";

export interface LocalProviders extends AgentDataProviders {
  readonly store: LocalStore;
  readonly tasks: TaskProvider;
  readonly state: StateProvider;
  readonly milestones: MilestoneProvider;
  readonly memory: MemoryProvider;
}

/** Every domain on one local folder. */
export function createLocalProviders(
  options: LocalStoreOptions & { readonly taskPrefix: string; readonly memoryFolder?: string },
): LocalProviders {
  const store = new LocalStore(options);
  return {
    store,
    tasks: new LocalTaskProvider(store, { prefix: options.taskPrefix }),
    state: new LocalStateProvider(store),
    milestones: new LocalMilestoneProvider(store),
    memory: new LocalMemoryProvider(
      store,
      options.memoryFolder === undefined ? {} : { prefix: options.memoryFolder },
    ),
  };
}

export {
  LocalMemoryProvider,
  LocalMilestoneProvider,
  LocalStateProvider,
  LocalStore,
  LocalTaskProvider,
};
export type { LocalStoreOptions };
