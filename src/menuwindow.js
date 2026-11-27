// The action menu as a standard Windows tree view. Screen readers handle all
// navigation natively: Up/Down move, Right opens a group, Left closes it,
// typing a letter jumps to the next item starting with it.
//
// Enter on an item closes the window and returns what was chosen:
//   { id }                 run the action
//   { id, value }          run it with a typed value
//   { id, choice }         run it with one of its choices (index)
// Escape returns null.

import { runForm } from './winrun.js';

const SCRIPT = String.raw`
$form = New-Object System.Windows.Forms.Form
$form.Text = 'FM-DX actions'
$form.StartPosition = 'CenterScreen'
$form.ClientSize = New-Object System.Drawing.Size(560, 560)
$form.TopMost = $true
$form.KeyPreview = $true
$form.Font = New-Object System.Drawing.Font('Segoe UI', 11)

$tree = New-Object System.Windows.Forms.TreeView
$tree.SetBounds(12, 12, 536, 490)
$tree.HideSelection = $false
$tree.AccessibleName = 'Actions'

$hint = New-Object System.Windows.Forms.Label
$hint.Text = 'Enter does the action. Right opens a group, Left closes it. Escape closes this window.'
$hint.SetBounds(12, 508, 536, 44)

$form.Controls.Add($tree)
$form.Controls.Add($hint)

$script:result = $null
$select = $null
foreach ($g in @($data.groups)) {
    $gn = New-Object System.Windows.Forms.TreeNode([string]$g.label)
    [void]$tree.Nodes.Add($gn)
    foreach ($it in @($g.items)) {
        $n = New-Object System.Windows.Forms.TreeNode([string]$it.label)
        $n.Tag = $it
        [void]$gn.Nodes.Add($n)
        if ($it.kind -eq 'choices') {
            $i = 0
            foreach ($c in @($it.choices)) {
                $cn = New-Object System.Windows.Forms.TreeNode([string]$c.label)
                $cn.Tag = [pscustomobject]@{ kind = 'choice'; id = $it.id; choice = $i; current = [bool]$c.current }
                [void]$n.Nodes.Add($cn)
                $i++
            }
        }
        if ($data.selectedId -ne $null -and [string]$it.id -eq [string]$data.selectedId) { $select = $n }
    }
}

function AskValue([string]$prompt, [string]$default) {
    $d = New-Object System.Windows.Forms.Form
    $d.Text = $prompt
    $d.StartPosition = 'CenterParent'
    $d.ClientSize = New-Object System.Drawing.Size(420, 130)
    $d.FormBorderStyle = 'FixedDialog'
    $d.MinimizeBox = $false; $d.MaximizeBox = $false
    $d.Font = $form.Font
    $l = New-Object System.Windows.Forms.Label
    $l.Text = $prompt
    $l.SetBounds(12, 10, 396, 24)
    $t = New-Object System.Windows.Forms.TextBox
    $t.SetBounds(12, 38, 396, 28)
    $t.AccessibleName = $prompt
    $t.Text = $default
    $ok = New-Object System.Windows.Forms.Button
    $ok.Text = 'OK'; $ok.SetBounds(232, 86, 84, 32)
    $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = 'Cancel'; $cancel.SetBounds(324, 86, 84, 32)
    $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
    $d.AcceptButton = $ok; $d.CancelButton = $cancel
    $l.TabIndex = 0; $t.TabIndex = 1; $ok.TabIndex = 2; $cancel.TabIndex = 3
    $d.Controls.AddRange(@($l, $t, $ok, $cancel))
    $d.Add_Shown({ $t.Focus(); $t.SelectAll() })
    if ($d.ShowDialog($form) -eq [System.Windows.Forms.DialogResult]::OK -and $t.Text.Trim() -ne '') { return $t.Text.Trim() }
    return $null
}

function Finish($r) {
    $script:result = $r
    $form.Close()
}

function Activate($node) {
    if ($node -eq $null) { return }
    $tag = $node.Tag
    if ($tag -eq $null) { $node.Toggle(); return }                      # group
    switch ($tag.kind) {
        'choices' {
            $node.Expand()
            foreach ($c in $node.Nodes) { if ($c.Tag.current) { $tree.SelectedNode = $c; return } }
            if ($node.Nodes.Count) { $tree.SelectedNode = $node.Nodes[0] }
        }
        'choice' { Finish ([pscustomobject]@{ id = $tag.id; choice = $tag.choice }) }
        'ask' {
            $v = AskValue ([string]$tag.prompt) ([string]$tag.default)
            if ($v -ne $null) { Finish ([pscustomobject]@{ id = $tag.id; value = $v }) }
        }
        default { Finish ([pscustomobject]@{ id = $tag.id }) }
    }
}

$tree.Add_KeyDown({ param($s, $e)
    if ($e.KeyCode -eq 'Return') { $e.Handled = $true; $e.SuppressKeyPress = $true; Activate $tree.SelectedNode }
})
$tree.Add_NodeMouseDoubleClick({ param($s, $e) Activate $e.Node })
$form.Add_KeyDown({ param($s, $e)
    if ($e.KeyCode -eq 'Escape') { $e.Handled = $true; $e.SuppressKeyPress = $true; $form.Close() }
})

$form.Add_Shown({
    BringToFront $form
    $tree.Focus()
    if ($select -ne $null) { $select.EnsureVisible(); $tree.SelectedNode = $select }
    elseif ($tree.Nodes.Count) { $tree.SelectedNode = $tree.Nodes[0] }
    $test = $env:FMDX_MENU_SELFTEST
    if ($test) {
        [Console]::Error.WriteLine("SELFTEST foreground=$(IsForeground $form) focused=$($tree.Focused) selected=$($tree.SelectedNode.Text) groups=$($tree.Nodes.Count)")
        foreach ($g in $tree.Nodes) {
            [Console]::Error.WriteLine("SELFTEST [$($g.Text)]")
            foreach ($n in $g.Nodes) {
                [Console]::Error.WriteLine("SELFTEST   $($n.Tag.id) $($n.Tag.kind): $($n.Text)")
                foreach ($c in $n.Nodes) { [Console]::Error.WriteLine("SELFTEST     #$($c.Tag.choice): $($c.Text)") }
            }
        }
        # FMDX_MENU_SELFTEST = "<id>", "<id>=<value>" or "<id>#<choice index>"
        if ($test -match '^(\d+)=(.*)$') { Finish ([pscustomobject]@{ id = $matches[1]; value = $matches[2] }) }
        elseif ($test -match '^(\d+)#(\d+)$') { Finish ([pscustomobject]@{ id = $matches[1]; choice = [int]$matches[2] }) }
        elseif ($test -eq 'cancel') { $form.Close() }
        else { Finish ([pscustomobject]@{ id = $test }) }
    }
})

[void]$form.ShowDialog()
if ($script:result) { [Console]::Out.WriteLine(($script:result | ConvertTo-Json -Compress)) }
`;

// groups: [{ label, items: [{ id, label, kind: 'run'|'ask'|'choices', prompt, default, choices: [{ label, current }] }] }]
export async function showMenu(groups, { selectedId = null } = {}) {
    const { stdout, stderr, code } = await runForm(SCRIPT, { groups, selectedId });
    if (process.env.FMDX_MENU_SELFTEST && stderr) process.stderr.write(stderr);
    const line = stdout.trim().split(/\r?\n/).pop();
    if (line) {
        try { return JSON.parse(line); } catch { /* fall through */ }
    }
    if (code !== 0 && stderr.trim()) throw new Error(stderr.trim().split(/\r?\n/)[0]);
    return null;
}
