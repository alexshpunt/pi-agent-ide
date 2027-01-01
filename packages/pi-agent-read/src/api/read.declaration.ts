/** A file as text, a folder as names, a picture for image(), any other file as bytes. With filter or map: an array made from the lines of a file, for large files. */
export declare function read(source: string, options?: {
  filter?: (line: string, index: number) => unknown; // index starts at 0
  map?: (line: string, index: number) => unknown;
}): Promise<any>;
