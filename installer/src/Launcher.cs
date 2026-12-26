using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace YaCrossfade
{
    static class LauncherProgram
    {
        private const string AppUrl = "http://localhost:3456";
        private const string VisualizerUrl = "http://localhost:3456/visualizer.html";
        private const int ServerPort = 3456;
        private static Process _nodeProcess;
        private static NotifyIcon _trayIcon;
        private static string _appDir;
        private static string _dataDir;
        private static readonly object _procLock = new object();
        private static bool _isExiting;

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool createdNew;
            using (var mutex = new Mutex(true, "Local\\YaCrossfadeLauncherMutex", out createdNew))
            {
                if (!createdNew)
                {
                    OpenUrl(AppUrl);
                    return;
                }

                _appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
                _dataDir = Path.Combine(_appDir, "data");
                try { Directory.CreateDirectory(_dataDir); } catch { }

                Application.ApplicationExit += OnExit;
                SystemEvents.SessionEnding += OnSessionEnding;

                Icon icon = null;
                try { icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
                if (icon == null) icon = SystemIcons.Application;

                var menu = new ContextMenuStrip();
                menu.Items.Add("Открыть плеер", null, (s, e) => OpenUrl(AppUrl));
                menu.Items.Add("Второй экран (визуализация)", null, (s, e) => OpenUrl(VisualizerUrl));
                menu.Items.Add("Открыть папку данных", null, (s, e) => OpenFolder(_dataDir));
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Перезапустить сервер", null, (s, e) => RestartServer());
                menu.Items.Add("Выход (остановить сервер)", null, (s, e) => Shutdown());

                _trayIcon = new NotifyIcon
                {
                    Icon = icon,
                    Text = "YaCrossfade — Банкетный DJ-плеер",
                    ContextMenuStrip = menu,
                    Visible = true
                };
                _trayIcon.DoubleClick += (s, e) => OpenUrl(AppUrl);

                if (!IsPortOpen(ServerPort))
                {
                    StartServer();
                    WaitForPort(ServerPort, 6000);
                }

                OpenUrl(AppUrl);

                try
                {
                    _trayIcon.ShowBalloonTip(
                        2500,
                        "YaCrossfade запущен",
                        "Плеер работает в фоне. Нажмите на значок в трее, чтобы открыть или остановить.",
                        ToolTipIcon.Info
                    );
                }
                catch { }

                Application.Run();
            }
        }

        private static string ResolveNodeExe()
        {
            string bundled = Path.Combine(_appDir, "runtime", "node.exe");
            if (File.Exists(bundled)) return bundled;
            return "node";
        }

        private static void StartServer()
        {
            lock (_procLock)
            {
                if (_isExiting) return;
                string scriptPath = Path.Combine(_appDir, "server", "index.js");
                if (!File.Exists(scriptPath))
                {
                    MessageBox.Show(
                        "Не найден файл server\\index.js.\nПереустановите YaCrossfade.",
                        "Ошибка YaCrossfade",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return;
                }

                string logPath = Path.Combine(_dataDir, "server.log");
                var psi = new ProcessStartInfo
                {
                    FileName = ResolveNodeExe(),
                    Arguments = "\"server/index.js\"",
                    WorkingDirectory = _appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };

                try
                {
                    var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                    DataReceivedEventHandler logger = (sender, e) =>
                    {
                        if (string.IsNullOrEmpty(e.Data)) return;
                        try
                        {
                            File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + e.Data + Environment.NewLine);
                        }
                        catch { }
                    };
                    proc.OutputDataReceived += logger;
                    proc.ErrorDataReceived += logger;
                    proc.Start();
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    _nodeProcess = proc;
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        "Не удалось запустить встроенный сервер:\n" + ex.Message,
                        "Ошибка YaCrossfade",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
            }
        }

        private static void StopServer()
        {
            lock (_procLock)
            {
                if (_nodeProcess == null) return;
                try
                {
                    if (!_nodeProcess.HasExited)
                    {
                        _nodeProcess.Kill();
                        _nodeProcess.WaitForExit(2000);
                    }
                }
                catch { }
                try { _nodeProcess.Dispose(); } catch { }
                _nodeProcess = null;
            }
        }

        private static void RestartServer()
        {
            StopServer();
            Thread.Sleep(350);
            StartServer();
            WaitForPort(ServerPort, 5000);
            OpenUrl(AppUrl);
        }

        private static void Shutdown()
        {
            _isExiting = true;
            StopServer();
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
                _trayIcon = null;
            }
            Application.Exit();
        }

        private static void OnExit(object sender, EventArgs e)
        {
            _isExiting = true;
            StopServer();
            if (_trayIcon != null)
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
                _trayIcon = null;
            }
        }

        private static void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            _isExiting = true;
            StopServer();
        }

        private static bool IsPortOpen(int port)
        {
            try
            {
                using (var client = new TcpClient())
                {
                    var result = client.BeginConnect("127.0.0.1", port, null, null);
                    bool success = result.AsyncWaitHandle.WaitOne(250);
                    if (!success) return false;
                    client.EndConnect(result);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void WaitForPort(int port, int timeoutMs)
        {
            int waited = 0;
            while (waited < timeoutMs)
            {
                if (IsPortOpen(port)) return;
                Thread.Sleep(150);
                waited += 150;
            }
        }

        private static void OpenUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch { }
        }

        private static void OpenFolder(string path)
        {
            try
            {
                Directory.CreateDirectory(path);
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + path + "\"") { UseShellExecute = true });
            }
            catch { }
        }
    }
}
