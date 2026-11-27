// Accessible server picker: a standard Windows list box shown through
// PowerShell + Windows Forms, which every Windows 10/11 machine has.
// Screen readers read the focused list item and its position natively.

import { runForm } from './winrun.js';

const SCRIPT = String.raw`
$all = @($data.servers)

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Choose an FM-DX server'
$form.StartPosition = 'CenterScreen'
$form.ClientSize = New-Object System.Drawing.Size(720, 520)
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font('Segoe UI', 11)

$listLabel = New-Object System.Windows.Forms.Label
$listLabel.Text = '&Servers'
$listLabel.SetBounds(12, 10, 690, 24)

$list = New-Object System.Windows.Forms.ListBox
$list.SetBounds(12, 36, 696, 330)
$list.IntegralHeight = $false
$list.AccessibleName = 'Servers'

$searchLabel = New-Object System.Windows.Forms.Label
$searchLabel.Text = 'Search by &name, city or country'
$searchLabel.SetBounds(12, 376, 690, 24)

$search = New-Object System.Windows.Forms.TextBox
$search.SetBounds(12, 402, 696, 28)
$search.AccessibleName = 'Search by name, city or country'
$search.Text = [string]$data.query

$offline = New-Object System.Windows.Forms.CheckBox
$offline.Text = 'Include &offline servers'
$offline.SetBounds(12, 438, 400, 28)
$offline.Checked = [bool]$data.includeOffline

$ok = New-Object System.Windows.Forms.Button
$ok.Text = '&Connect'
$ok.SetBounds(512, 478, 96, 32)
$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = 'Cancel'
$cancel.SetBounds(612, 478, 96, 32)
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$form.AcceptButton = $ok
$form.CancelButton = $cancel

# Tab order: list first, then search, checkbox, buttons.
$listLabel.TabIndex = 0; $list.TabIndex = 1
$searchLabel.TabIndex = 2; $search.TabIndex = 3
$offline.TabIndex = 4; $ok.TabIndex = 5; $cancel.TabIndex = 6
$form.Controls.AddRange(@($listLabel, $list, $searchLabel, $search, $offline, $ok, $cancel))

$script:shown = @()
function Refill {
    $q = $search.Text.Trim().ToLowerInvariant()
    $keep = $null
    if ($list.SelectedIndex -ge 0 -and $list.SelectedIndex -lt $script:shown.Count) { $keep = $script:shown[$list.SelectedIndex].url }
    $script:shown = @($all | Where-Object { ($offline.Checked -or $_.online) -and ($q -eq '' -or $_.search.Contains($q)) })
    $list.BeginUpdate()
    $list.Items.Clear()
    foreach ($s in $script:shown) { [void]$list.Items.Add($s.label) }
    $list.EndUpdate()
    if ($script:shown.Count -gt 0) {
        $idx = 0
        if ($keep) { for ($i = 0; $i -lt $script:shown.Count; $i++) { if ($script:shown[$i].url -eq $keep) { $idx = $i; break } } }
        $list.SelectedIndex = $idx
    }
    $listLabel.Text = "&Servers, $($script:shown.Count) shown"
    $list.AccessibleName = "Servers, $($script:shown.Count) shown"
}

$script:result = $null
function Accept {
    if ($list.SelectedIndex -ge 0 -and $list.SelectedIndex -lt $script:shown.Count) {
        $script:result = $script:shown[$list.SelectedIndex].url
        $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
        $form.Close()
    }
}
$ok.Add_Click({ Accept })
$list.Add_DoubleClick({ Accept })
$search.Add_TextChanged({ Refill })
$offline.Add_CheckedChanged({ Refill })
# Down arrow in the search box goes straight to the list.
$search.Add_KeyDown({ param($s, $e) if ($e.KeyCode -eq 'Down') { $list.Focus(); $e.Handled = $true } })

$form.Add_Shown({
    BringToFront $form
    $list.Focus()
    if ($env:FMDX_PICKER_SELFTEST) {
        [Console]::Error.WriteLine("SELFTEST foreground=$(IsForeground $form) focused=$($list.Focused) count=$($script:shown.Count) first=$($list.Items[0])")
        $list.SelectedIndex = [Math]::Min(1, $script:shown.Count - 1)
        Accept
    }
})

Refill
# Start on the server we are connected to, if it is in the list.
if ($data.current) {
    for ($i = 0; $i -lt $script:shown.Count; $i++) {
        if ($script:shown[$i].url.TrimEnd('/').ToLowerInvariant() -eq ([string]$data.current).TrimEnd('/').ToLowerInvariant()) { $list.SelectedIndex = $i; break }
    }
}
[void]$form.ShowDialog()
if ($script:result) { [Console]::Out.WriteLine($script:result) }
`;

function label(e) {
    const where = [e.city, e.countryName || e.country].filter(Boolean).join(', ');
    return [e.name || 'unnamed', where, e.status !== 1 ? 'offline' : null].filter(Boolean).join(', ');
}

// Resolves to the chosen URL, or null if cancelled.
export async function pickServer(servers, { query = '', includeOffline = false, current = null } = {}) {
    const { stdout, stderr, code } = await runForm(SCRIPT, {
        query,
        includeOffline,
        current,
        servers: servers.map((e) => ({
            label: label(e),
            url: e.url,
            online: e.status === 1,
            search: [e.name, e.city, e.countryName, e.country].filter(Boolean).join(' ').toLowerCase(),
        })),
    });
    if (process.env.FMDX_PICKER_SELFTEST && stderr) process.stderr.write(stderr);
    const url = stdout.trim().split(/\r?\n/).pop();
    if (url) return url;
    if (code !== 0 && stderr.trim()) throw new Error(stderr.trim().split(/\r?\n/)[0]);
    return null;
}
