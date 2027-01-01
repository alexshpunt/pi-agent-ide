export declare function text(value: unknown): void;
export declare function image(picture: unknown): void; // a picture from read(), or a data URL
export declare function store(key: string, value: unknown): void; // across calls; undefined deletes the key
export declare function load(key: string): any;
