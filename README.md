# Paperclip for VS Code

An open-source VS Code extension that connects the current workspace to a local [Paperclip](https://github.com/paperclipai/paperclip) instance.

## What it does

- Shows whether the local Paperclip server is ready.
- Opens the Paperclip dashboard.
- Starts Paperclip when requested.
- Binds the open VS Code folder to a Paperclip project workspace.
- Creates Paperclip tasks explicitly against that bound project workspace.

The extension is deliberately scoped to the folder currently open in VS Code. It does not copy files into another project, commit changes, push branches, or publish workspace contents. Paperclip remains responsible for the task execution workflow; review changes in VS Code before committing them.

## Use

1. Start Paperclip, or run **Paperclip: Start and Open Dashboard** from the Command Palette.
2. Open the repository you want to work on in VS Code.
3. Run **Paperclip: Bind Current Workspace**.
4. Run **Paperclip: Create Task** to create a task for the bound repository workspace.

The extension defaults to `http://127.0.0.1:3100`. Configure `paperclip.baseUrl` if your Paperclip instance uses another address. `paperclip.cliPath` can point to a specific Paperclip CLI executable.

## Development

```sh
npm install
npm run compile
```

Press `F5` in VS Code to launch an Extension Development Host.

## Privacy and credentials

The extension communicates with the configured Paperclip URL and the local `git` executable. It does not collect telemetry. Repository URLs are sanitized before being sent during workspace binding so embedded HTTP credentials are not forwarded.

## License

MIT. See [LICENSE](LICENSE).
