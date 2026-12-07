import * as vscode from "vscode";
import * as http from "node:http";
import * as https from "node:https";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawn } from "node:child_process";

type JsonObject = Record<string, unknown>;

interface Company {
  id: string;
  name: string;
}

interface Project {
  id: string;
  name: string;
  description?: string | null;
}

interface Workspace {
  id: string;
  name: string;
  cwd?: string | null;
  sourceType?: string;
}

interface HealthResponse {
  status?: string;
  version?: string;
}

interface GitMetadata {
  cwd: string;
  remoteUrl: string | null;
  branch: string | null;
}

const stateKeys = {
  companyId: "paperclip.companyId",
  projectId: "paperclip.projectId",
  workspaceId: "paperclip.workspaceId",
  workspacePath: "paperclip.workspacePath"
} as const;

function unwrap<T>(value: unknown): T {
  if (value && typeof value === "object" && "data" in value) {
    return (value as { data: T }).data;
  }
  return value as T;
}

function normalizeList<T>(value: unknown): T[] {
  const unwrapped = unwrap<unknown>(value);
  if (Array.isArray(unwrapped)) {
    return unwrapped as T[];
  }
  if (unwrapped && typeof unwrapped === "object" && "items" in unwrapped) {
    const items = (unwrapped as { items: unknown }).items;
    return Array.isArray(items) ? items as T[] : [];
  }
  return [];
}

class PaperclipClient {
  private readonly baseUrl: URL;

  constructor(baseUrl: string) {
    this.baseUrl = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  }

  async request<T>(method: string, route: string, body?: JsonObject): Promise<T> {
    const target = new URL(route.replace(/^\//, ""), this.baseUrl);
    const payload = body ? JSON.stringify(body) : undefined;
    const transport = target.protocol === "https:" ? https : http;

    return new Promise<T>((resolve, reject) => {
      const request = transport.request(target, {
        method,
        headers: {
          Accept: "application/json",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {})
        }
      }, (response) => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => raw += chunk);
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`Paperclip returned HTTP ${status}: ${raw.slice(0, 300)}`));
            return;
          }
          if (!raw.trim()) {
            resolve(undefined as T);
            return;
          }
          try {
            resolve(JSON.parse(raw) as T);
          } catch {
            reject(new Error("Paperclip returned an invalid JSON response."));
          }
        });
      });
      request.on("error", reject);
      if (payload) request.write(payload);
      request.end();
    });
  }

  health(): Promise<HealthResponse> {
    return this.request<HealthResponse>("GET", "/api/health");
  }

  async companies(): Promise<Company[]> {
    return normalizeList<Company>(await this.request("GET", "/api/companies"));
  }

  async projects(companyId: string): Promise<Project[]> {
    return normalizeList<Project>(await this.request("GET", `/api/companies/${companyId}/projects`));
  }

  async workspaces(projectId: string): Promise<Workspace[]> {
    return normalizeList<Workspace>(await this.request("GET", `/api/projects/${projectId}/workspaces`));
  }

  async createProject(companyId: string, body: JsonObject): Promise<JsonObject> {
    return unwrap<JsonObject>(await this.request("POST", `/api/companies/${companyId}/projects`, body));
  }

  async createWorkspace(projectId: string, body: JsonObject): Promise<JsonObject> {
    return unwrap<JsonObject>(await this.request("POST", `/api/projects/${projectId}/workspaces`, body));
  }

  async createIssue(companyId: string, body: JsonObject): Promise<JsonObject> {
    return unwrap<JsonObject>(await this.request("POST", `/api/companies/${companyId}/issues`, body));
  }
}

function getConfiguration(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("paperclip");
}

function getClient(): PaperclipClient {
  return new PaperclipClient(getConfiguration().get<string>("baseUrl", "http://127.0.0.1:3100"));
}

function workspaceRoot(): string | null {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
}

function runGit(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout: 5000 }, (error, stdout) => {
      resolve(error ? null : stdout.trim() || null);
    });
  });
}

function safeRemoteUrl(remote: string | null): string | null {
  if (!remote) return null;
  try {
    const parsed = new URL(remote);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return remote;
  }
}

async function gitMetadata(cwd: string): Promise<GitMetadata> {
  const remote = await runGit(cwd, ["remote", "get-url", "origin"]);
  const branch = await runGit(cwd, ["branch", "--show-current"]);
  return { cwd, remoteUrl: safeRemoteUrl(remote), branch };
}

function nameForFolder(cwd: string): string {
  return path.basename(cwd) || "VS Code workspace";
}

function matchingWorkspace(workspaces: Workspace[], cwd: string): Workspace | undefined {
  const wanted = path.resolve(cwd);
  return workspaces.find((workspace) => workspace.cwd && path.resolve(workspace.cwd) === wanted);
}

async function chooseCompany(client: PaperclipClient): Promise<Company | undefined> {
  const companies = await client.companies();
  if (companies.length === 0) {
    throw new Error("Paperclip has no company available for this workspace.");
  }
  if (companies.length === 1) return companies[0];
  const picked = await vscode.window.showQuickPick(
    companies.map((company) => ({ label: company.name, description: company.id, company })),
    { placeHolder: "Choose the Paperclip company for this workspace" }
  );
  return picked?.company;
}

async function bindWorkspace(context: vscode.ExtensionContext): Promise<void> {
  const cwd = workspaceRoot();
  if (!cwd) {
    vscode.window.showWarningMessage("Open a folder in VS Code before binding it to Paperclip.");
    return;
  }

  const client = getClient();
  const metadata = await gitMetadata(cwd);
  const company = await chooseCompany(client);
  if (!company) return;

  const projects = await client.projects(company.id);
  let project = projects.find((candidate) => candidate.name === nameForFolder(cwd));
  if (!project) {
    const existing = await vscode.window.showQuickPick([
      ...projects.map((candidate) => ({ label: candidate.name, description: "Use existing Paperclip project", project: candidate })),
      { label: `$(add) Create project “${nameForFolder(cwd)}”`, description: "Create a private project for this VS Code workspace", project: undefined }
    ], { placeHolder: "Choose a Paperclip project for this workspace" });
    if (!existing) return;
    project = existing.project;
  }

  if (!project) {
    const created = await client.createProject(company.id, {
      name: nameForFolder(cwd),
      description: `VS Code workspace at ${cwd}`,
      visibility: "private",
      workspace: {
        name: nameForFolder(cwd),
        sourceType: metadata.remoteUrl ? "git_repo" : "local_path",
        cwd,
        repoUrl: metadata.remoteUrl,
        repoRef: metadata.branch,
        defaultRef: metadata.branch,
        isPrimary: true
      }
    });
    project = (created.project ?? created) as Project;
  }

  const existingWorkspaces = await client.workspaces(project.id);
  let projectWorkspace = matchingWorkspace(existingWorkspaces, cwd);
  if (!projectWorkspace) {
    const createdWorkspace = await client.createWorkspace(project.id, {
      name: nameForFolder(cwd),
      sourceType: metadata.remoteUrl ? "git_repo" : "local_path",
      cwd,
      repoUrl: metadata.remoteUrl,
      repoRef: metadata.branch,
      defaultRef: metadata.branch,
      visibility: "default",
      isPrimary: existingWorkspaces.length === 0
    });
    projectWorkspace = (createdWorkspace.workspace ?? createdWorkspace) as Workspace;
  }

  await context.workspaceState.update(stateKeys.companyId, company.id);
  await context.workspaceState.update(stateKeys.projectId, project.id);
  await context.workspaceState.update(stateKeys.workspaceId, projectWorkspace.id);
  await context.workspaceState.update(stateKeys.workspacePath, cwd);
  vscode.window.showInformationMessage(`Paperclip is bound to ${project.name} at ${cwd}.`);
}

function savedBinding(context: vscode.ExtensionContext): { companyId: string; projectId: string; workspaceId: string; workspacePath: string } | null {
  const companyId = context.workspaceState.get<string>(stateKeys.companyId);
  const projectId = context.workspaceState.get<string>(stateKeys.projectId);
  const workspaceId = context.workspaceState.get<string>(stateKeys.workspaceId);
  const workspacePath = context.workspaceState.get<string>(stateKeys.workspacePath);
  if (!companyId || !projectId || !workspaceId || !workspacePath) return null;
  return { companyId, projectId, workspaceId, workspacePath };
}

async function createTask(context: vscode.ExtensionContext): Promise<void> {
  const binding = savedBinding(context);
  const cwd = workspaceRoot();
  if (!binding || !cwd || path.resolve(binding.workspacePath) !== path.resolve(cwd)) {
    vscode.window.showWarningMessage("Bind the current VS Code workspace to Paperclip first.");
    return;
  }

  const title = await vscode.window.showInputBox({
    prompt: "What should Paperclip work on in this repository?",
    placeHolder: "Describe the task",
    validateInput: (value) => value.trim() ? undefined : "Enter a task description."
  });
  if (!title) return;

  const client = getClient();
  const issue = await client.createIssue(binding.companyId, {
    title: title.trim(),
    description: `Created from VS Code workspace: ${cwd}`,
    status: "todo",
    priority: "medium",
    projectId: binding.projectId,
    projectWorkspaceId: binding.workspaceId
  });
  const issueId = typeof issue.id === "string" ? issue.id : "created issue";
  vscode.window.showInformationMessage(`Paperclip task created: ${issueId}`);
}

async function waitForHealth(client: PaperclipClient, timeoutMs = 30000): Promise<HealthResponse> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await client.health();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Paperclip did not become ready.");
}

function resolveCliPath(): string {
  const configured = getConfiguration().get<string>("cliPath", "paperclipai");
  if (configured !== "paperclipai" || fs.existsSync(configured)) return configured;
  const localPath = path.join(os.homedir(), ".local", "node-v24.23.0-linux-x64", "bin", "paperclipai");
  return fs.existsSync(localPath) ? localPath : configured;
}

async function startPaperclip(): Promise<HealthResponse> {
  const client = getClient();
  try {
    return await client.health();
  } catch {
    const child = spawn(resolveCliPath(), ["run"], {
      cwd: os.homedir(),
      detached: true,
      stdio: "ignore"
    });
    child.unref();
    return waitForHealth(client);
  }
}

async function openDashboard(): Promise<void> {
  const baseUrl = getConfiguration().get<string>("baseUrl", "http://127.0.0.1:3100");
  await vscode.env.openExternal(vscode.Uri.parse(baseUrl));
}

export function activate(context: vscode.ExtensionContext): void {
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  status.command = "paperclip.showStatus";
  context.subscriptions.push(status);

  const updateStatus = async (): Promise<void> => {
    try {
      const health = await getClient().health();
      const binding = savedBinding(context);
      status.text = "$(check) Paperclip";
      status.tooltip = `Paperclip ready${health.version ? ` (${health.version})` : ""}${binding ? `\nBound: ${binding.workspacePath}` : "\nNo VS Code workspace bound"}`;
      status.backgroundColor = undefined;
    } catch {
      status.text = "$(circle-slash) Paperclip";
      status.tooltip = "Paperclip is offline. Run ‘Paperclip: Start and Open Dashboard’.";
      status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    }
    status.show();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("paperclip.openDashboard", openDashboard),
    vscode.commands.registerCommand("paperclip.startAndOpen", async () => {
      try {
        await startPaperclip();
        await openDashboard();
        await updateStatus();
      } catch (error) {
        vscode.window.showErrorMessage(`Could not start Paperclip: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
    vscode.commands.registerCommand("paperclip.bindWorkspace", () => bindWorkspace(context).catch((error) => {
      vscode.window.showErrorMessage(`Could not bind workspace: ${error instanceof Error ? error.message : String(error)}`);
    })),
    vscode.commands.registerCommand("paperclip.createTask", () => createTask(context).catch((error) => {
      vscode.window.showErrorMessage(`Could not create Paperclip task: ${error instanceof Error ? error.message : String(error)}`);
    })),
    vscode.commands.registerCommand("paperclip.showStatus", async () => {
      const binding = savedBinding(context);
      try {
        const health = await getClient().health();
        vscode.window.showInformationMessage(`Paperclip is ready${health.version ? ` (${health.version})` : ""}${binding ? `; bound to ${binding.workspacePath}` : "; no workspace bound"}.`);
      } catch {
        vscode.window.showWarningMessage("Paperclip is offline. Start it from the Command Palette.");
      }
    })
  );

  const intervalSeconds = Math.max(5, getConfiguration().get<number>("pollIntervalSeconds", 15));
  const timer = setInterval(() => void updateStatus(), intervalSeconds * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
  void updateStatus();

  if (getConfiguration().get<boolean>("autoStart", false)) {
    void startPaperclip().then(updateStatus).catch(() => updateStatus());
  }
}

export function deactivate(): void {
  // Paperclip is intentionally left running when VS Code closes.
}
