/** What a program that loads the modules of the IDE gives to each of them. */
export interface ModuleContext {
  readonly preferences: Readonly<Record<string, string>>;
  readonly animationsEnabled?: () => boolean;
}
