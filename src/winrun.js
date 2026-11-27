// Runs a Windows Forms script through Windows PowerShell 5.1, which is part
// of every Windows 10/11 installation, so no extra software is needed.
// The script gets one argument: the path of a JSON file holding `data`.
// Resolves to { stdout, stderr, code }.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Shared PowerShell prelude: load Windows Forms, read the JSON data, make
// stdout UTF-8, and define BringToFront() for windows started from a console.
export const PS_PRELUDE = String.raw`
param([string]$DataPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class FgWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
}
"@
[System.Windows.Forms.Application]::EnableVisualStyles()
$data = Get-Content -LiteralPath $DataPath -Raw -Encoding UTF8 | ConvertFrom-Json

function BringToFront($f) {
    # A tapped Alt key lets a window started from a console take the foreground.
    [FgWin]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
    [void][FgWin]::SetForegroundWindow($f.Handle)
    [FgWin]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
    $f.Activate()
}
function IsForeground($f) { return ([FgWin]::GetForegroundWindow() -eq $f.Handle) }
`;

export function runForm(script, data) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmdx-win-'));
    const scriptPath = path.join(dir, 'form.ps1');
    const dataPath = path.join(dir, 'data.json');
    // PowerShell 5.1 needs a BOM to read the script as UTF-8.
    fs.writeFileSync(scriptPath, '﻿' + PS_PRELUDE + script, 'utf8');
    fs.writeFileSync(dataPath, JSON.stringify(data), 'utf8');
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };

    return new Promise((resolve, reject) => {
        const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath, dataPath],
            { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        ps.stdout.setEncoding('utf8');
        ps.stderr.setEncoding('utf8');
        ps.stdout.on('data', (d) => { stdout += d; });
        ps.stderr.on('data', (d) => { stderr += d; });
        ps.on('error', (e) => { cleanup(); reject(e); });
        ps.on('close', (code) => { cleanup(); resolve({ stdout, stderr, code }); });
    });
}
