export { ResourceScheduler, resourceScheduler, type ResourceAccess } from "./resource-scheduler.ts";
export {
  EDIT_EXECUTION_TIMEOUT_MS,
  EDIT_WAIT_TIMEOUT_MS,
  ideToolTimeoutMs,
  reportToolEffect,
  runWithToolDeadline,
  runWithinToolDeadline,
  trackToolCleanup,
  type DeadlineEffect,
  ToolDeadlineError,
} from "./tool-deadline.ts";
export { resourceAccesses } from "./resource-access.ts";
export {
  fileTextDigest,
  fileTextKeys,
  FILE_TEXT_READ_EVENT,
  type FileTextRead,
} from "./file-text-read.ts";
export { ResourceError } from "./resource-error.ts";
export {
  resourceErrorMetadata,
  withProviderReason,
  type ResourceErrorMetadata,
  type ResourceRateLimit,
} from "./resource-error-metadata.ts";
export type {
  AgentContent,
  AgentContentBlock,
  CustomContent,
  ImageContent,
  TextContent,
} from "./content.ts";

export type {
  ContentCapability,
  ContentConversionAttempt,
  ContentConversionContext,
  ContentConverter,
  ContentConverterRegistration,
  ContentDescription,
  ContentFile,
  ContentInput,
  ContentProgramResult,
  ContentRemoteFile,
  ContentTarget,
} from "./content-conversion/content-converter.ts";

export { CONTENT_FILE_HEAD_BYTES } from "./content-conversion/content-converter.ts";

export { scriptResult } from "./script-result.ts";
export { renderContentDescription } from "./content-conversion/content-description.ts";

export { type ContentHost, createContentHost } from "./content-conversion/content-host.ts";

export {
  type ContentRunner,
  createContentRunner,
  targetsEqual,
  UnsupportedContentError,
} from "./content-conversion/content-runner.ts";

export { connectContentConverter } from "./content-conversion/connect-plugin.ts";

export {
  CONTENT_API_VERSION,
  CONTENT_CONVERTER_REGISTER_EVENT,
  CONTENT_HOST_READY_EVENT,
  CONTENT_PROTOCOL,
  type ContentConverterRegistrationRequest,
  type ContentHostReady,
  isContentConverterRegistrationRequest,
  isContentHostReady,
} from "./content-conversion/plugin-protocol.ts";

export {
  isContentConversionAttempt,
  isContentConversionContext,
  isContentConverter,
  isContentConverterRegistration,
  isContentInput,
  isContentTarget,
} from "./content-conversion/validation.ts";

export type {
  ReadableResource,
  ReadWriteResource,
  Resource,
  ResourceBase,
  ResourceByteRead,
  ResourceByteRange,
  ResourceOperationContext,
  ResourceRead,
  ResourceWrite,
  WritableResource,
} from "./resource.ts";

export type {
  ResourceResolutionAttempt,
  ResourceResolver,
  ResourceResolverContext,
  ResourceTryResolve,
} from "./resolver.ts";

export {
  isAgentContent,
  isResource,
  isResourceResolutionAttempt,
  isResourceResolver,
} from "./validation.ts";
export {
  readUnchanged,
  type FileGeneration,
  type FileGenerationReader,
  type UnchangedRead,
} from "./unchanged-read.ts";
