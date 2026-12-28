param(
  [string]$RectFile = '',
  [switch]$Swallow
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$src = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public class PetMouseHook {
  public delegate IntPtr Proc(int nCode, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int x; public int y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MSLLHOOKSTRUCT {
    public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MSG {
    public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam;
    public uint time; public POINT pt;
  }

  [DllImport("user32.dll", SetLastError = true)]
  public static extern IntPtr SetWindowsHookEx(int idHook, Proc lpfn, IntPtr hMod, uint dwThreadId);
  [DllImport("user32.dll")]
  public static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")]
  public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
  [DllImport("user32.dll")]
  public static extern bool TranslateMessage(ref MSG lpMsg);
  [DllImport("user32.dll")]
  public static extern IntPtr DispatchMessage(ref MSG lpMsg);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto)]
  public static extern IntPtr GetModuleHandle(string lpModuleName);

  static volatile bool swallow = false;
  static volatile bool menuOpen = false;
  static volatile int rx = 0, ry = 0, rw = 0, rh = 0;
  static volatile bool rectValid = false;
  static string rectFile = null;
  static Proc proc;
  static StreamWriter w;

  public static void Init() {
    w = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    w.AutoFlush = true;
    Console.SetOut(w);
  }

  public static void Configure(string file, bool doSwallow) {
    rectFile = file;
    swallow = doSwallow;
    if (!string.IsNullOrEmpty(rectFile)) {
      var t = new System.Threading.Timer(_ => Poll(), null, 0, 250);
      GC.KeepAlive(t);
    }
  }

  static void Poll() {
    try {
      if (string.IsNullOrEmpty(rectFile) || !File.Exists(rectFile)) { rectValid = false; swallow = false; menuOpen = false; return; }
      DateTime mtime = File.GetLastWriteTimeUtc(rectFile);
      double age = (DateTime.UtcNow - mtime).TotalSeconds;
      // heartbeat: the shell rewrites this file every second.
      // if it goes 25s stale the shell is gone, so exit and stop eating clicks.
      if (age > 25.0) {
        Console.WriteLine("HOOK-STALE-EXIT");
        Console.Out.Flush();
        Environment.Exit(0);
      }
      if (age > 6.0) { rectValid = false; swallow = false; menuOpen = false; return; }
      string[] p = File.ReadAllText(rectFile).Trim().Split(' ');
      int a, b, c, d;
      if (p.Length >= 4 && int.TryParse(p[0], out a) && int.TryParse(p[1], out b)
          && int.TryParse(p[2], out c) && int.TryParse(p[3], out d) && c > 0 && d > 0) {
        rx = a; ry = b; rw = c; rh = d; rectValid = true;
        swallow = p.Length >= 5 && p[4].Trim() == "1";
        // field 6 = menu open flag: while the menu is up we report every left-down
        // so the shell can close it when the click lands outside the menu.
        menuOpen = p.Length >= 6 && p[5].Trim() == "1";
      } else { rectValid = false; swallow = false; menuOpen = false; }
    } catch { rectValid = false; swallow = false; menuOpen = false; }
  }

  static IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      int msg = wParam.ToInt32();
      if (msg == 0x0201 && menuOpen) {
        MSLLHOOKSTRUCT s2 = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        Console.WriteLine("LCLICK " + s2.pt.x + " " + s2.pt.y);
        Console.Out.Flush();
      }
      if (msg == 0x0204) {
        MSLLHOOKSTRUCT s = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
        Console.WriteLine("RAW " + s.pt.x + " " + s.pt.y + " rv=" + rectValid + " sw=" + swallow + " in=" + (rectValid && s.pt.x >= rx && s.pt.x < rx + rw && s.pt.y >= ry && s.pt.y < ry + rh));
        Console.Out.Flush();
        if (rectValid && s.pt.x >= rx && s.pt.x < rx + rw && s.pt.y >= ry && s.pt.y < ry + rh) {
          Console.WriteLine("RCLICK " + s.pt.x + " " + s.pt.y);
          Console.Out.Flush();
          if (swallow) return (IntPtr)1;
        }
      }
    }
    return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
  }

  public static bool Start() {
    Init();
    proc = new Proc(HookProc);
    IntPtr h = SetWindowsHookEx(14, proc, GetModuleHandle(null), 0);
    if (h == IntPtr.Zero) return false;
    Console.WriteLine("HOOK-READY");
    Console.Out.Flush();
    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
      TranslateMessage(ref msg);
      DispatchMessage(ref msg);
    }
    UnhookWindowsHookEx(h);
    return true;
  }
}
'@

Add-Type -TypeDefinition $src -Language CSharp
[PetMouseHook]::Configure($RectFile, [bool]$Swallow)
if (-not [PetMouseHook]::Start()) {
  [Console]::WriteLine('HOOK-FAILED')
  exit 1
}
