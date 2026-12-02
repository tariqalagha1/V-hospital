// VH Windows launcher — a tray application that runs the VH server and opens the app.
// Compiled with the .NET Framework compiler that ships with Windows; no runtime install required.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Threading;
using System.Windows.Forms;

static class VH
{
    static Process server;
    static NotifyIcon tray;
    static string root;
    static int port = 4173;
    static Mutex single;
    static string logPath;

    static void Log(string line)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(logPath));
            File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line + Environment.NewLine);
        }
        catch { }
    }

    static string FindNode()
    {
        string local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            @"hermes\tools\node-26.12.1-win32-x64\node.exe");
        if (File.Exists(local)) return local;
        foreach (string dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
        {
            try
            {
                string candidate = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch { }
        }
        return null;
    }

    static bool PortOpen(int p)
    {
        try
        {
            using (var c = new TcpClient()) { c.Connect("127.0.0.1", p); return c.Connected; }
        }
        catch { return false; }
    }

    static void StartServer()
    {
        if (server != null && !server.HasExited) return;
        string node = FindNode();
        if (node == null)
        {
            MessageBox.Show("Node.js was not found. VH needs Node 22 or newer.", "VH", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Application.Exit();
            return;
        }
        // development application: dev.mjs permits the local insecure configuration that production
        // start.mjs deliberately refuses without VH_KEY_PASSPHRASE
        var psi = new ProcessStartInfo(node, "dev.mjs")
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.EnvironmentVariables["PORT"] = port.ToString();
        psi.EnvironmentVariables["VH_LOG_DIR"] = Path.Combine(root, "data", "logs");
        psi.EnvironmentVariables["VH_COOKIE_SECURE"] = "0";
        server = Process.Start(psi);
        server.OutputDataReceived += (s, e) => { };
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();

        Log("launching " + node + " dev.mjs on port " + port);
        for (int i = 0; i < 160; i++)
        {
            if (PortOpen(port)) { Log("ready on port " + port); return; }
            if (server.HasExited) { Log("server exited with code " + server.ExitCode); return; }
            Thread.Sleep(250);
        }
        Log("server did not become ready on port " + port);
    }

    // A port already serving VH means another instance owns it: attach instead of starting a second server.
    static bool ExistingVH(int p)
    {
        try
        {
            using (var http = new System.Net.Http.HttpClient { Timeout = TimeSpan.FromSeconds(2) })
            {
                var body = http.GetStringAsync("http://127.0.0.1:" + p + "/").Result;
                return body.Contains("Hospital Manager");
            }
        }
        catch { return false; }
    }

    static int PickPort()
    {
        for (int candidate = port; candidate < port + 11; candidate++)
        {
            if (!PortOpen(candidate)) return candidate;
            if (ExistingVH(candidate)) { Log("reusing existing instance on " + candidate); return candidate; }
        }
        return port;
    }

    static void Open()
    {
        StartServer();
        if (!PortOpen(port))
        {
            MessageBox.Show("The VH server did not start on port " + port + ".\r\nRun start.mjs from a console to see the error.",
                "VH", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        Process.Start(new ProcessStartInfo("http://127.0.0.1:" + port + "/") { UseShellExecute = true });
    }

    [STAThread]
    static void Main()
    {
        root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        logPath = Path.Combine(root, "data", "logs", "vh-launcher.log");
        string envPort = Environment.GetEnvironmentVariable("VH_PORT");
        if (envPort != null) int.TryParse(envPort, out port);
        port = PickPort();

        bool created;
        single = new Mutex(true, "VH.HospitalManager.Launcher", out created);
        if (!created)
        {
            // the owning launcher already runs the server: open the browser only, never spawn a second one
            Log("another launcher owns the server; opening the existing instance on " + port);
            Process.Start(new ProcessStartInfo("http://127.0.0.1:" + port + "/") { UseShellExecute = true });
            Thread.Sleep(500);
            return;
        }

        var menu = new ContextMenuStrip();
        menu.Items.Add("Open VH", null, (s, e) => Open());
        menu.Items.Add("Open data folder", null, (s, e) => Process.Start("explorer.exe", Path.Combine(root, "data")));
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Stop and exit", null, (s, e) => { Shutdown(); Application.Exit(); });

        tray = new NotifyIcon
        {
            Icon = SystemIcons.Application,
            Visible = true,
            Text = "VH Hospital Management",
            ContextMenuStrip = menu
        };
        tray.DoubleClick += (s, e) => Open();

        tray.BalloonTipTitle = "VH Hospital Management";
        tray.BalloonTipText = "Starting the server. Double-click the tray icon to open VH.";
        tray.ShowBalloonTip(3000);

        StartServer();
        Open();

        Application.Run();
    }

    static void Shutdown()
    {
        Log("shutting down");
        try
        {
            if (server != null && !server.HasExited)
            {
                server.Kill();
                if (!server.WaitForExit(5000)) Log("server did not exit within 5s");
            }
        }
        catch (Exception ex) { Log("shutdown error: " + ex.Message); }
        try { if (single != null) single.ReleaseMutex(); } catch { }
        try { if (tray != null) { tray.Visible = false; tray.Dispose(); } } catch { }
    }
}
