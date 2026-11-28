// Save a section as another agent would: node foreign-write.mjs <issue-uuid> <section> <expected-version> <body>
const [issueId, section, expected, body] = process.argv.slice(2);
const response = await fetch(`${process.env.PI_AGENT_STATE_SUPABASE_URL}/rest/v1/rpc/task_memory_section_write`, {
  method: "POST",
  headers: { apikey: process.env.PI_AGENT_STATE_SUPABASE_SECRET_KEY, "Content-Type": "application/json" },
  body: JSON.stringify({ p_issue_id: issueId, p_section: section, p_body: body, p_expected_version: Number(expected), p_author: "foreign-agent" }),
});
console.log(`foreign write ${response.status} ${await response.text()}`);
