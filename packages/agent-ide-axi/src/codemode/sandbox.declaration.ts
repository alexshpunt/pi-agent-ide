export declare function text(value: unknown): void;
export declare function image(picture: unknown): void; // a picture from read(), or a data URL
export declare function store(key: string, value: unknown): void; // across calls; undefined deletes the key; limits: 262,144 characters of JSON for a value, 1,048,576 for all values
export declare function load(key: string): any;
