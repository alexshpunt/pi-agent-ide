# Batch recovery

Text mutation recovery belongs to `pi-agent-text-editor` and has two internal parts.

- The batch coordinator owns the execution journal and final results for the original tool call IDs.
- The editor core owns text-specific dependency rules and executes safe calls through the normal mutation path.

## Native Codemode

Eligible local text edits in one native Codemode script accumulate into one batch planned against a shared file snapshot. Each batched child returns acceptance, not a written-file result. Write is immediate: it commits earlier pending edits, then saves its file and finishes its own post-edit processing before returning. Planning checks anchors and overlapping changes without writing. A boundary commits the batch once through the normal editor queue, guards and Resource writes. For batched edits, registered resource post-edit handlers stay deferred until the end of that script, once per surviving resource.

Another tool, a whole-file operation, or an ineligible resource-owned selector ends the pending batch before its own execution. Remote or provider-owned sources, Search sets spanning several files, pending-edit results and results owned by other tools remain boundaries. Later local edits start a new batch. Ordinary script exceptions still commit accepted independent edits. Agent aborts and script deadlines discard pending writes; already committed batches remain committed.

Search selections that resolve to one local file join the shared snapshot batch: native Search values, match objects and their IDs, numbered `:line` and `:match` selectors, and single-file `:all` sets. Their owner supplies omitted source and target fields before read history is considered. Explicit paths still constrain their anchors. A Search result passed as a source with explicit selectors limits those selectors to its issued ranges, as it does outside a batch.

Another process can write a file of the batch while it is pending. When a later call finds a changed file, every accepted call is planned again on the current text. Search selectors resolve again through their owner, preserving numbered-selection remapping and complete-query refresh semantics. Commit plans the whole batch inside the write and runs it again on the current text when the file changed before the write, like a single edit. A call whose anchor no longer resolves, or that now overlaps an earlier call, fails alone and writes nothing; the other calls are written. Commit still checks file existence. The parent result preserves native child receipts and adds final file effects and `editorBatches` states keyed by child call ID. A failed commit makes the parent a tool error and lists each call that was not applied, with its position in the script and the anchor that failed. Accepted child calls alone are not proof of persistence.

Successful acceptance returns `pending`. Automatic commits record observed file and operation effects with accepted child call IDs. Each operation also lists its own files: those it changed, may have changed or left unchanged. A failed commit preserves applied effects and does not replay edits. The parent keeps these receipts under `editorBatchResults` when they fit the result budget. For larger batches, `editorBatchReceipts.fullOutput` points to a local JSON copy available for the lifetime of the runtime.

Local replace/insert acceptances carry reserved RESULT# handles. A successful commit maps each call's actual inserted ranges through all batch peers, checks the written snapshot and confirms its handle. The script receives the `RESULT#<uuid>` id of the acceptance. Search or a dependent replace can consume that id directly; the dependency boundary commits first. Original child receipts remain pending. Failed, cancelled, unsupported or uncertain writes do not grant targets. Immediate resource-owned mutations share the same post-edit scope and final parent presentation. Final formatting that changes source bytes makes earlier targets stale; targets are never rebound to formatted text.

This is not a transaction over arbitrary JavaScript. Native Codemode stores and other completed tool effects are not rolled back. Standalone editor batching keeps its existing execution path.

## Execution states

Every call starts as `pending`. The aggregate executor changes it to `running`, then to `completed` or a failure state. Failures record whether an effect was `not-applied`, `applied`, or `unknown`.

A running call becomes `failed-unknown` when an exception crosses the executor without a more precise effect report. Applied and unknown calls are never executed again.

## Recovery rules

A required selector passed as an empty string is rejected without candidate lines. Empty optional selectors are treated as omitted. An oversized rejected selector is shown as an excerpt with its original length. If two planned edits overlap, the refusal names the current selector and the earlier tool's range in the shared snapshot. Read the current text before choosing a new selector.

All calls of a batch are planned against the same snapshots. A call whose selector does not resolve, or that overlaps an earlier call, fails alone; the other calls are written. The editor does not retry a failed call.

Plugin mutation tools participate automatically because batching uses the same registration metadata and execution function.

## Results

The coordinator keeps one result for each original call ID. Completed calls keep their normal result. Failed calls keep their original structured failure when one exists. Calls that cannot run receive an explicit failure with the batch ID and final state.

Every final state other than `completed` is emitted as a Pi tool error while preserving its structured result.
