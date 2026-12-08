// Minimal MCP Apps host for screenshots/tests: renders a tool's view in an iframe.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

const qs = new URLSearchParams(location.search);
const toolName = qs.get("tool")!;
const args = JSON.parse(qs.get("args") ?? "{}");
const theme = qs.get("theme") ?? "light";
let id = 0;
async function rpc(method: string, params: any = {}) {
  const res = await fetch("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const text = await res.text();
  const msgs = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
  const m = (msgs.length ? msgs : [JSON.parse(text)]).find((x: any) => x.id === id);
  if (m.error) throw new Error(JSON.stringify(m.error));
  return m.result;
}
(async () => {
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "harness", version: "1" } });
  const tools = (await rpc("tools/list")).tools;
  const tool = tools.find((t: any) => t.name === toolName);
  const uri = tool._meta.ui.resourceUri;
  const html = (await rpc("resources/read", { uri })).contents[0].text;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
  iframe.style.cssText = "width:100%;height:100%;border:0";
  document.getElementById("frame")!.appendChild(iframe);
  const bridge = new AppBridge(null, { name: "harness", version: "1" }, { serverTools: {}, openLinks: {} } as any, {
    hostContext: { theme, displayMode: "inline", availableDisplayModes: ["inline"], platform: "web" },
  } as any);
  bridge.oncalltool = async (params) => rpc("tools/call", params);
  (bridge as any).onsizechange = ({ height }: any) => { if (height) iframe.style.height = height + "px"; };
  bridge.oninitialized = async () => {
    await bridge.sendToolInput({ arguments: args });
    const result = await rpc("tools/call", { name: toolName, arguments: args });
    await bridge.sendToolResult(result);
    (window as any).__toolResultSent = true;
  };
  iframe.srcdoc = html;
  await new Promise((r) => (iframe.onload = r));
  await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!));
})().catch((e) => { document.body.insertAdjacentHTML("beforeend", `<pre id="err">${e}</pre>`); console.error(e); });
