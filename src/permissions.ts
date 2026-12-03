export const permissionModes = [
  { value: "edits", label: "Approve edits", note: "Review file changes and commands that need write access" },
  { value: "commands", label: "Approve commands", note: "Allow file edits and review each shell command" },
  { value: "full", label: "Full permissions", note: "Run workspace edits and commands without prompts" },
] as const;

export type PermissionMode = typeof permissionModes[number]["value"];
export type ApprovalRequest =
  | { kind: "edit"; path: string; before: string; after: string }
  | { kind: "create"; path: string; content: string }
  | { kind: "command" | "writable-command"; bin: string; args: string[] };
export type Approve = (request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>;

function reviewText(value: string): string {
  return value.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function approvalReview(request: ApprovalRequest): { title: string; detail: string } {
  if (request.kind === "edit") {
    return { title: "Approve edit", detail: `${reviewText(JSON.stringify(request.path))}\nRemove\n${reviewText(request.before)}\nInsert\n${reviewText(request.after)}` };
  }
  if (request.kind === "create") {
    return { title: "Approve new file", detail: `${reviewText(JSON.stringify(request.path))}\n\n${reviewText(request.content)}` };
  }
  return {
    title: request.kind === "writable-command" ? "Approve command with write access" : "Approve command",
    detail: reviewText(JSON.stringify([request.bin, ...request.args])),
  };
}
