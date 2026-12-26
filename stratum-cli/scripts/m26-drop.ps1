param([string]$Document, [int]$DotPid, [string]$TelegramCode, [string]$DotCode, [string]$SecondDocument)
# El gesto de arrastre solo empieza dentro de una ventana vacía del test.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public class DocumentDrop : Control {
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Rectangle rect);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    public static void Shot(IntPtr h, string path) {
        Rectangle r;
        if (!GetWindowRect(h, out r)) return;
        using (var b = new Bitmap(r.Width-r.X, r.Height-r.Y))
        using (var g = Graphics.FromImage(b)) {
            var dc = g.GetHdc();
            try { PrintWindow(h, dc, 2); } finally { g.ReleaseHdc(dc); }
            b.Save(path, System.Drawing.Imaging.ImageFormat.Png);
        }
    }
    public static void Send(IntPtr target, params string[] paths) {
        if (Application.OleRequired() != System.Threading.ApartmentState.STA)
            throw new Exception("OLE needs STA");
        SetProcessDPIAware();
        Rectangle box;
        if (target == IntPtr.Zero || !GetWindowRect(target, out box))
            throw new Exception("Dot is not visible");
        // GetWindowRect devuelve left, top, right, bottom.
        Point center = new Point((box.X+box.Width)/2, (box.Y+box.Height)/2);
        Func<bool> overDot = () => GetAncestor(WindowFromPoint(Cursor.Position), 2) == target;
        Point initial = Cursor.Position;
        Point start = new Point(center.X-150,center.Y);
        bool pressed=false;
        if (Control.MouseButtons != MouseButtons.None) throw new Exception("Mouse busy");
        try {
            SetForegroundWindow(target);
            Cursor.Position = center;
            if (!overDot()) throw new Exception("Dot is not in front");
            using (var control = new Form()) {
                control.FormBorderStyle = FormBorderStyle.None;
                control.ShowInTaskbar = false;
                control.StartPosition = FormStartPosition.Manual;
                control.Bounds = new Rectangle(center.X-170, center.Y-20, 140, 40);
                control.TopMost = true;
                control.Show();
                Application.DoEvents();
                if (!overDot()) throw new Exception("Test window covers Dot");
                var data = new DataObject();
                var files = new System.Collections.Specialized.StringCollection();
                files.AddRange(paths);
                data.SetFileDropList(files);
                control.QueryContinueDrag += (s,e) => {
                    if (e.EscapePressed || (e.Action == DragAction.Drop && !overDot())) {
                        e.Action = DragAction.Cancel;
                    }
                };
                Cursor.Position = start;
                if (WindowFromPoint(start) != control.Handle || Cursor.Position != start)
                    throw new Exception("Test source not visible");
                mouse_event(2,0,0,0,UIntPtr.Zero);
                pressed=true;
                Application.DoEvents();
                var move = System.Threading.Tasks.Task.Run(() => {
                    System.Threading.Thread.Sleep(120);
                    if (Cursor.Position == start) Cursor.Position = center;
                    System.Threading.Thread.Sleep(180);
                    if (Cursor.Position == center) Cursor.Position = new Point(center.X+1,center.Y);
                    System.Threading.Thread.Sleep(200);
                    mouse_event(4,0,0,0,UIntPtr.Zero);
                    pressed=false;
                });
                var effect = control.DoDragDrop(data, DragDropEffects.Copy);
                move.Wait();
                if (effect != DragDropEffects.Copy)
                    throw new Exception("Dot did not accept the file");
            }
        } finally {
            if (pressed) mouse_event(4,0,0,0,UIntPtr.Zero);
            if (Math.Abs(Cursor.Position.X-center.X)<=1 && Cursor.Position.Y==center.Y)
                Cursor.Position = initial;
        }
    }
}
'@
$dot = Get-Process -Id $DotPid
if ($dot.ProcessName -ne 'stratum-dot') { throw 'Expected Dot' }
function Wait-ForTestState([string]$Label, [scriptblock]$Probe) {
    $end = [DateTime]::UtcNow.AddSeconds(25)
    do {
        $found = & $Probe
        if ($found) { return $found }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $end)
    throw "Timeout: $Label"
}
$handle = Wait-ForTestState 'main window' { $dot.Refresh(); if ($dot.MainWindowHandle -ne [IntPtr]::Zero) { $dot.MainWindowHandle } }
$window = [Windows.Automation.AutomationElement]::FromHandle($handle)
function Get-DotElements {
    $window.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
}
function Find-DotControl([string]$Name, [string]$Kind = 'Button') {
    Get-DotElements | Where-Object { $_.Current.Name -eq $Name -and $_.Current.ControlType.ProgrammaticName -eq "ControlType.$Kind" -and $_.Current.IsEnabled } | Select-Object -First 1
}
function Invoke-DotButton([string]$Name) {
    $button = Wait-ForTestState $Name { Find-DotControl $Name }
    $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Get-Draft {
    $field = Find-DotControl 'Ask Stratum' 'Edit'
    if ($field) { $field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern) }
}
function Save-DotShot([string]$Name) {
    if ($env:STRATUM_E2E_SHOTS) {
        Start-Sleep -Milliseconds 250
        [DocumentDrop]::Shot($handle, (Join-Path $env:STRATUM_E2E_SHOTS "$Name.png"))
    }
}
try {
    $null = Wait-ForTestState 'Telegram -> Dot' { (Get-DotElements).Current.Name -match $TelegramCode }
    Save-DotShot '01-telegram'
    Invoke-DotButton 'New conversation'
    Invoke-DotButton 'Start new conversation'
    $null = Wait-ForTestState 'new conversation' { (Get-Draft) -and !((Get-DotElements).Current.Name -match $TelegramCode) }
    Write-Output 'PASS Telegram visible in Dot, new conversation'
    [DocumentDrop]::Send($handle, $Document)
    $null = Wait-ForTestState 'native drop' { Find-DotControl 'Share with box' }
    Save-DotShot '02-confirm'
    Invoke-DotButton 'Cancel'
    $null = Wait-ForTestState 'cancel' { !(Find-DotControl 'Share with box') }
    if (@(Get-ChildItem (Join-Path $env:USERPROFILE '.stratum/companion/exchange')).Count -ne 1) {throw 'Unexpected file after cancel'}
    (Get-Draft).SetValue('Lee el codigo del PDF')
    [DocumentDrop]::Send($handle, $Document)
    Invoke-DotButton 'Share with box'
    $draft = Wait-ForTestState 'document in draft' {
        $value = (Get-Draft).Current.Value
        if ($value -match '\[Document: /exchange/') { $value }
    }
    if (!$draft.StartsWith('Lee el codigo del PDF') -or $draft.Contains($env:USERPROFILE) -or $draft.Contains('Resumen prueba')) {throw 'Draft content mismatch'}
    Save-DotShot '03-draft'
    Write-Output 'PASS drop, cancel, confirm and draft'
    Invoke-DotButton 'Send message'
    $null = Wait-ForTestState 'answer from PDF' { (Get-DotElements).Current.Name -match $DotCode }
    Save-DotShot '04-dot'
    $null = Wait-ForTestState 'ready for batch' { Get-Draft }
    [DocumentDrop]::Send($handle, [string[]]@($Document, $SecondDocument))
    $null = Wait-ForTestState 'both filenames visible' {
        $names = (Get-DotElements).Current.Name
        ($names -match 'Resumen prueba M26.pdf') -and ($names -match 'Factura privada M26.docx')
    }
    Invoke-DotButton 'Share with box'
    $draft = Wait-ForTestState 'ordered batch' {
        $value = (Get-Draft).Current.Value
        if ($value -match '#1 \[Document: /exchange/document-[a-f0-9]+\.pdf\]\s+#2 \[Document: /exchange/document-[a-f0-9]+\.docx\]') { $value }
    }
    if ($draft.Contains($env:USERPROFILE) -or $draft.Contains('Resumen prueba') -or $draft.Contains('Factura privada')) {throw 'Original name in draft'}
    Write-Output 'PASS native multi-drop in order, two copies and no automatic send'
    Invoke-DotButton 'System'
    Invoke-DotButton 'Quit Stratum Dot (the daemon keeps running)'
} catch {
    (Get-DotElements).Current.Name | Select-Object -Last 18 | Write-Output
    throw
}
