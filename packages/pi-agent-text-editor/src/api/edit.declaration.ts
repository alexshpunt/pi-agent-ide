/** Changes a file: your function gets the whole text and returns the new text. Resolves to false if nothing changed. */
export declare function edit(path: string, change: (text: string) => string): Promise<boolean>;
/** Changes all of the files or none. */
export declare function edit(paths: string[], change: (texts: string[]) => string[]): Promise<boolean>;
/** Creates a file or replaces all of its text. Resolves to false if nothing changed, and to the new address if a service made one. */
export declare function write(path: string, text: string): Promise<boolean | string>;
