import { execFile } from 'node:child_process';
import { glob, opendir, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HubError } from './hub-error.mjs';

const windows = process.platform === 'win32';
const localAbsolute = path => typeof path === 'string' && !path.includes('\0') &&
  (windows ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path));

async function readableDirs(dirs) {
  const checked = await Promise.all(dirs.map(async dir => {
    try {
      await (await opendir(dir.path)).close();
      return dir;
    } catch { /* The entry may be inaccessible or have been removed. */ }
  }));
  return checked.filter(Boolean);
}

export async function listDirectories(path) {
  if (!path) {
    const roots = windows ? [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => letter + ':\\') : ['/'];
    return { path: null, parent: null, directories: await readableDirs(roots.map(path => ({ name: path, path }))) };
  }
  if (!localAbsolute(path)) throw new HubError(400, 'INVALID_DIRECTORY', '请输入本机的绝对路径');
  path = resolve(path);
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new HubError(404, 'NOT_FOUND', '目录不存在');
    if (['EACCES', 'EPERM'].includes(error.code)) throw new HubError(403, 'FORBIDDEN', '无法读取此目录');
    throw error;
  }
  const dirs = entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink())
    .map(({ name }) => ({ name, path: join(path, name) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const parent = dirname(path);
  return { path, parent: parent === path ? null : parent, directories: await readableDirs(dirs) };
}

const sshDirective = /^\s*(host|hostname|user|match|include)(?:\s*=\s*|\s+|$)(.*)$/i;
const sshArgument = /\s*(?:"((?:\\"|[^"])*)"|((?:\\[ \t"#]|[^\s"#])+))/gy;

async function readSshConfig(path) {
  if (windows && /^[\\/]{2}/.test(path)) return '';
  try {
    return (await stat(path)).isFile() ? await readFile(path, 'utf8') : '';
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return '';
    throw error;
  }
}

async function sshIncludes(sshDir, home, value) {
  const path = /^~[\\/]/.test(value) ? resolve(home, value.slice(2)) : resolve(sshDir, value);
  if (!value || value.includes('\0') || (windows && /^[\\/]{2}/.test(path))) return [];
  if (!/[*?\[]/.test(path)) return [path];
  const paths = [];
  for await (const match of glob(path)) paths.push(match);
  return paths.sort();
}

export async function listSshHosts(home = homedir()) {
  const sshDir = join(home, '.ssh');
  const hosts = new Map();

  async function parse(path, followIncludes, block = []) {
    for (const line of (await readSshConfig(path)).split(/\r?\n/)) {
      const directive = sshDirective.exec(line);
      if (!directive) continue;
      const key = directive[1].toLowerCase();
      if (key === 'match') {
        block = [];
        continue;
      }
      if (key === 'include' && !followIncludes) continue;
      const values = Array.from(directive[2].matchAll(sshArgument), ([, quoted, plain]) =>
        quoted === undefined ? plain.replace(/\\([ \t"#])/g, '$1') : quoted.replace(/\\"/g, '"'));
      if (key === 'host') {
        block = values.filter(alias => alias && !/[*?!\0]/.test(alias)).map(alias => {
          if (!hosts.has(alias)) hosts.set(alias, { alias, hostName: null, user: null });
          return hosts.get(alias);
        });
      } else if (key === 'include') {
        for (const value of values) {
          for (const included of await sshIncludes(sshDir, home, value)) await parse(included, false, block);
        }
      } else if (values[0]) {
        const field = key === 'hostname' ? 'hostName' : 'user';
        for (const host of block) host[field] ??= values[0];
      }
    }
  }

  await parse(join(sshDir, 'config'), true);
  return [...hosts.values()];
}

const folderDialog = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class AgentHubFolderPicker {
    // Methods through GetResult, in the order defined by IFileDialog.
    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr filters);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem item);
        void SetFolder(IShellItem item);
        void GetFolder(out IShellItem item);
        void GetCurrentSelection(out IShellItem item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName(out IntPtr name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint format, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid iid, out IShellItem item);

    private delegate IntPtr WindowHook(int code, IntPtr window, IntPtr data);
    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int kind, WindowHook callback, IntPtr module, uint thread);
    [DllImport("user32.dll")]
    private static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr window, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    private static int ShowTopmost(IFileDialog dialog) {
        const int cbt = 5, activate = 5;
        const uint noResizeMoveOrActivate = 0x13;
        WindowHook callback = delegate(int code, IntPtr window, IntPtr data) {
            if (code == activate) {
                var name = new StringBuilder(32);
                GetClassName(window, name, name.Capacity);
                if (name.ToString() == "#32770") {
                    SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, noResizeMoveOrActivate);
                }
            }
            return CallNextHookEx(IntPtr.Zero, code, window, data);
        };
        IntPtr hook = SetWindowsHookEx(cbt, callback, IntPtr.Zero, GetCurrentThreadId());
        if (hook == IntPtr.Zero) throw new Win32Exception();
        try { return dialog.Show(IntPtr.Zero); }
        finally {
            UnhookWindowsHookEx(hook);
            GC.KeepAlive(callback);
        }
    }

    public static string Show(string initial, string title, string button) {
        var clsid = new Guid("dc1c5a9c-e88a-4dde-a5a1-60f82a20aef7");
        var dialog = (IFileDialog)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
        try {
            const uint pickFolders = 0x20, forceFileSystem = 0x40, dontAddToRecent = 0x02000000;
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | pickFolders | forceFileSystem | dontAddToRecent);
            dialog.SetTitle(title);
            dialog.SetOkButtonLabel(button);
            IShellItem item;
            var iid = typeof(IShellItem).GUID;
            if (!String.IsNullOrEmpty(initial) &&
                SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out item) == 0) {
                try { dialog.SetFolder(item); }
                finally { Marshal.ReleaseComObject(item); }
            }
            int status = ShowTopmost(dialog);
            if (status == unchecked((int)0x800704C7)) return null;
            Marshal.ThrowExceptionForHR(status);
            dialog.GetResult(out item);
            try {
                const uint fileSystemPath = 0x80058000;
                string path;
                item.GetDisplayName(fileSystemPath, out path);
                return path;
            } finally { Marshal.ReleaseComObject(item); }
        } finally { Marshal.ReleaseComObject(dialog); }
    }
}
'@
$initial = $env:AGENT_HUB_INITIAL_DIRECTORY
if (![IO.Directory]::Exists($initial)) { $initial = $null }
$path = [AgentHubFolderPicker]::Show($initial, '选择角色工作目录', '选择文件夹')
if ($path) {
  @{ cancelled = $false; path = $path } | ConvertTo-Json -Compress
} else {
  '{"cancelled":true}'
}
`;

export async function pickDirectory(initialDir, signal) {
  if (!windows) throw new HubError(501, 'UNSUPPORTED_PLATFORM', '系统选择需要 Windows，请使用浏览目录');
  if (initialDir != null && typeof initialDir !== 'string') {
    throw new HubError(400, 'INVALID_DIRECTORY', '初始目录需要是路径字符串');
  }
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(folderDialog, 'utf16le').toString('base64');
  try {
    const { stdout } = await promisify(execFile)(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded,
    ], {
      windowsHide: true, signal,
      env: { ...process.env, AGENT_HUB_INITIAL_DIRECTORY: localAbsolute(initialDir) ? initialDir : '' },
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (signal?.aborted) return { cancelled: true };
    console.error(error.stderr || error.message);
    throw new HubError(500, 'DIRECTORY_PICKER_FAILED', '无法打开系统目录窗口，请使用浏览目录');
  }
}
