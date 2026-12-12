import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage as message, fauxProvider, fauxToolCall as call } from "@earendil-works/pi-ai";

const candidate = { profile: "prmanager", name: "Candidate", task: "first candidate attempt" };

export default function (pi: ExtensionAPI) {
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "coding" }] });
  pi.registerProvider(faux.provider);
  const task = process.argv.at(-1) ?? "";
  if (!process.env.PI_DELEGATE_BOOTSTRAP) {
    faux.setResponses([
      message(call("delegate", candidate)),
      ({ messages }) => {
        const result = messages.findLast(entry => entry.role === "toolResult");
        const text = result?.content.find(item => item.type === "text")?.text;
        const job = JSON.parse(text ?? "null");
        return message(call("delegate", { ...candidate, task: "continued candidate attempt", continue: job.id }));
      },
      message(call("bash", { command: "printf 'review this fixture\\n' >> README.md" })),
      message(call("delegate", { profile: "crmanager", name: "Review", task: "/review uncommitted" })),
      message('<result>\n{"summary":"Offline delegates finished.","issue":null,"pr":null,"remaining":[]}\n</result>'),
    ]);
  } else if (task.includes("first candidate attempt")) {
    faux.setResponses([
      message(call("delegate_parallel", { tasks: ["One", "Two"].map(name => ({ profile: "thinker", name, task: "Research locally" })) })),
      message(call("delegate_verify", {})),
      message("Verified candidate."),
    ]);
  } else if (task === "/delegates-review") {
    faux.setResponses([({ messages }) => {
      if (!JSON.stringify(messages).includes("Delegated scope: Uncommitted snapshot")) throw new Error("Missing pinned review prompt");
      return message("Overall verdict: correct");
    }]);
  } else if (task.includes("continued candidate attempt")) {
    faux.setResponses([message("Continued candidate.")]);
  } else {
    faux.setResponses([
      message(call("codemode", { code: 'console.log(await tools.read({path:"README.md"}))' })),
      ({ messages }) => {
        const result = messages.findLast(entry => entry.role === "toolResult");
        if (!result || result.isError || !JSON.stringify(result.content).includes("fixture")) {
          throw new Error("The explicitly loaded codemode builtin could not read the fixture");
        }
        return message("Research result.");
      },
    ]);
  }
}
