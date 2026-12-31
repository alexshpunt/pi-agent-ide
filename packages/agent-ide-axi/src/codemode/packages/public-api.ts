import * as addressLines from "#src/api/address-lines.ts";
import * as connectDoctorPlugin from "#src/api/connect-doctor-plugin.ts";
import * as connectPlugin from "#src/api/connect-plugin.ts";
import * as connectTipProvider from "#src/api/connect-tip-provider.ts";
import * as diagnosticLog from "#src/api/diagnostic-log.ts";
import * as doctor from "#src/api/doctor.ts";
import * as documentation from "#src/api/documentation.ts";
import * as hooks from "#src/api/hooks.ts";
import * as linearAxi from "#src/api/linear-axi.ts";
import * as linearProject from "#src/api/linear-project.ts";
import * as pathIdentity from "#src/api/path-identity.ts";
import * as pluginProtocol from "#src/api/plugin-protocol.ts";
import * as read from "#src/api/read.ts";
import * as resource from "#src/api/resource.ts";
import * as settings from "#src/api/settings.ts";
import * as source from "#src/api/source.ts";
import * as textEditor from "#src/api/text-editor.ts";
import * as text from "#src/api/text.ts";
import * as tips from "#src/api/tips.ts";
import * as toolCatalog from "#src/api/tool-catalog.ts";
import * as toolConfig from "#src/api/tool-config.ts";
import * as toolchain from "#src/api/toolchain.ts";

/**
 * What a package can import from `pi-agent-ide` when it runs without Pi. It gets the modules of
 * this program and not the ones of an installed copy, so both sides know the same classes. The
 * public modules that are missing here need Pi.
 */
export const PUBLIC_API: Readonly<Record<string, unknown>> = {
  "pi-agent-ide/api/address-lines": addressLines,
  "pi-agent-ide/api/connect-doctor-plugin": connectDoctorPlugin,
  "pi-agent-ide/api/connect-plugin": connectPlugin,
  "pi-agent-ide/api/connect-tip-provider": connectTipProvider,
  "pi-agent-ide/api/diagnostic-log": diagnosticLog,
  "pi-agent-ide/api/doctor": doctor,
  "pi-agent-ide/api/documentation": documentation,
  "pi-agent-ide/api/hooks": hooks,
  "pi-agent-ide/api/linear-axi": linearAxi,
  "pi-agent-ide/api/linear-project": linearProject,
  "pi-agent-ide/api/path-identity": pathIdentity,
  "pi-agent-ide/api/plugin-protocol": pluginProtocol,
  "pi-agent-ide/api/read": read,
  "pi-agent-ide/api/resource": resource,
  "pi-agent-ide/api/settings": settings,
  "pi-agent-ide/api/source": source,
  "pi-agent-ide/api/text-editor": textEditor,
  "pi-agent-ide/api/text": text,
  "pi-agent-ide/api/tips": tips,
  "pi-agent-ide/api/tool-catalog": toolCatalog,
  "pi-agent-ide/api/tool-config": toolConfig,
  "pi-agent-ide/api/toolchain": toolchain,
};
