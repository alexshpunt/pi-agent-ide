type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapField(record: RecordValue, key: string, map: (value: unknown) => unknown): RecordValue {
  const value = map(record[key]);
  return value === record[key] ? record : { ...record, [key]: value };
}

function mapArray(value: unknown, map: (item: unknown) => unknown): unknown {
  if (!Array.isArray(value)) return value;
  const next = value.map(map);
  return next.some((item, index) => item !== value[index]) ? next : value;
}

/** Visit declaration locations used by Pi's flat, function-wrapped, Google and Bedrock payloads.
 * Do not recursively walk arbitrary message content or parameter schemas. */
function mapDeclarations(payload: unknown, map: (tool: RecordValue) => RecordValue): unknown {
  if (!isRecord(payload)) return payload;
  const declaration = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    if (typeof value.name === "string") return map(value);
    let next = value;
    for (const key of ["function", "toolSpec"]) {
      next = mapField(next, key, (tool) => (isRecord(tool) ? map(tool) : tool));
    }
    return mapField(next, "functionDeclarations", (tools) => mapArray(tools, declaration));
  };
  const tools = (record: RecordValue) =>
    mapField(record, "tools", (value) => mapArray(value, declaration));
  let next = tools(payload);
  for (const key of ["config", "toolConfig"]) {
    next = mapField(next, key, (value) => (isRecord(value) ? tools(value) : value));
  }
  return mapField(next, "input", (value) =>
    mapArray(value, (item) =>
      isRecord(item) && item.type === "additional_tools" ? tools(item) : item,
    ),
  );
}

/** Tells the model that tool_search loads tools for direct calls, not for scripts. */
export function explainDirectOnlyDiscovery(payload: unknown): unknown {
  return mapDeclarations(payload, (tool) =>
    tool.name === "tool_search" && typeof tool.description === "string"
      ? { ...tool, description: `For direct calls only. ${tool.description}` }
      : tool,
  );
}
