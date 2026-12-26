using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace YaCrossfadeSetup
{
    static class Program
    {
        public const string AppVersion = "1.3.0";
        public const string PayloadResourceName = "YaCrossfade.payload.zip";
        public const string UninstallKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\YaCrossfade";

        [STAThread]
        static int Main(string[] args)
        {
            bool silent = false;
            bool noStart = false;
            bool noShortcuts = false;
            bool noReg = false;
            string customDir = null;

            foreach (var arg in args)
            {
                if (string.Equals(arg, "/S", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(arg, "/VERYSILENT", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
                else if (string.Equals(arg, "/NOSTART", StringComparison.OrdinalIgnoreCase))
                {
                    noStart = true;
                }
                else if (string.Equals(arg, "/NOSHORTCUTS", StringComparison.OrdinalIgnoreCase))
                {
                    noShortcuts = true;
                }
                else if (string.Equals(arg, "/NOREG", StringComparison.OrdinalIgnoreCase))
                {
                    noReg = true;
                }
                else if (arg.StartsWith("/DIR=", StringComparison.OrdinalIgnoreCase))
                {
                    customDir = arg.Substring(5).Trim().Trim('"');
                }
            }

            string defaultDir = !string.IsNullOrEmpty(customDir)
                ? customDir
                : Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "YaCrossfade"
                );

            if (silent)
            {
                try
                {
                    InstallerCore.Install(defaultDir, !noShortcuts, !noShortcuts, !noReg, null);
                    if (!noStart) InstallerCore.LaunchApp(defaultDir);
                    return 0;
                }
                catch
                {
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(defaultDir, noStart, noShortcuts, noReg));
            return 0;
        }
    }

    static class InstallerCore
    {
        public static void Install(
            string installDir,
            bool desktopShortcut,
            bool startMenuShortcut,
            bool registerUninstall,
            Action<int, string> reportProgress)
        {
            if (string.IsNullOrWhiteSpace(installDir))
                throw new ArgumentException("Укажите папку установки.");

            installDir = Path.GetFullPath(installDir.Trim());
            Report(reportProgress, 3, "Остановка запущенных копий YaCrossfade...");
            KillProcessesInDir(installDir);
            Directory.CreateDirectory(installDir);

            Report(reportProgress, 8, "Распаковка файлов приложения и Node.js...");
            var asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(Program.PayloadResourceName))
            {
                if (stream == null)
                    throw new InvalidOperationException("Встроенный архив приложения не найден.");

                using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    int total = Math.Max(1, archive.Entries.Count);
                    int done = 0;
                    string fullRoot = installDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;

                    foreach (var entry in archive.Entries)
                    {
                        string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        // Safety: never overwrite existing user data/
                        if (rel.StartsWith("data" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        {
                            done++;
                            continue;
                        }

                        string destPath = Path.GetFullPath(Path.Combine(installDir, rel));
                        if (!destPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase) &&
                            !string.Equals(destPath, installDir, StringComparison.OrdinalIgnoreCase))
                        {
                            done++;
                            continue;
                        }

                        if (string.IsNullOrEmpty(entry.Name))
                        {
                            Directory.CreateDirectory(destPath);
                        }
                        else
                        {
                            string parent = Path.GetDirectoryName(destPath);
                            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                            entry.ExtractToFile(destPath, true);
                        }

                        done++;
                        if (done % 12 == 0 || done == total)
                        {
                            int pct = 8 + (int)((done / (double)total) * 80);
                            Report(reportProgress, Math.Min(88, pct), "Распаковка (" + done + " / " + total + ")...");
                        }
                    }
                }
            }

            string launcherExe = Path.Combine(installDir, "YaCrossfade.exe");
            string uninstallExe = Path.Combine(installDir, "Uninstall.exe");

            if (desktopShortcut || startMenuShortcut)
            {
                Report(reportProgress, 92, "Создание ярлыков...");
                if (desktopShortcut)
                {
                    string lnk = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                        "YaCrossfade.lnk"
                    );
                    CreateShortcut(lnk, launcherExe, installDir, "YaCrossfade — Банкетный DJ-плеер");
                }
                if (startMenuShortcut)
                {
                    string menuDir = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                        "YaCrossfade"
                    );
                    Directory.CreateDirectory(menuDir);
                    CreateShortcut(
                        Path.Combine(menuDir, "YaCrossfade.lnk"),
                        launcherExe,
                        installDir,
                        "YaCrossfade — Банкетный DJ-плеер"
                    );
                    if (File.Exists(uninstallExe))
                    {
                        CreateShortcut(
                            Path.Combine(menuDir, "Удалить YaCrossfade.lnk"),
                            uninstallExe,
                            installDir,
                            "Удалить YaCrossfade"
                        );
                    }
                }
            }

            if (registerUninstall)
            {
                Report(reportProgress, 96, "Регистрация в списке программ Windows...");
                RegisterUninstall(installDir, launcherExe, uninstallExe);
            }

            Report(reportProgress, 100, "Установка успешно завершена!");
        }

        public static void LaunchApp(string installDir)
        {
            try
            {
                string exe = Path.Combine(installDir, "YaCrossfade.exe");
                if (File.Exists(exe))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = exe,
                        WorkingDirectory = installDir,
                        UseShellExecute = true
                    });
                }
            }
            catch { }
        }

        private static void Report(Action<int, string> cb, int pct, string msg)
        {
            if (cb != null) cb(pct, msg);
        }

        private static void KillProcessesInDir(string dir)
        {
            string normalized = dir.TrimEnd(Path.DirectorySeparatorChar).ToLowerInvariant() + Path.DirectorySeparatorChar;
            string[] names = { "YaCrossfade", "node" };
            foreach (var name in names)
            {
                Process[] procs = null;
                try { procs = Process.GetProcessesByName(name); } catch { continue; }
                foreach (var p in procs)
                {
                    try
                    {
                        string exe = p.MainModule != null ? p.MainModule.FileName : null;
                        if (!string.IsNullOrEmpty(exe) && exe.ToLowerInvariant().StartsWith(normalized))
                        {
                            p.Kill();
                            p.WaitForExit(1500);
                        }
                    }
                    catch { }
                    finally
                    {
                        try { p.Dispose(); } catch { }
                    }
                }
            }
        }

        private static void CreateShortcut(string shortcutPath, string targetPath, string workingDir, string description)
        {
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                dynamic shell = Activator.CreateInstance(shellType);
                dynamic shortcut = shell.CreateShortcut(shortcutPath);
                shortcut.TargetPath = targetPath;
                shortcut.WorkingDirectory = workingDir;
                shortcut.Description = description;
                shortcut.IconLocation = targetPath + ",0";
                shortcut.Save();
            }
            catch { }
        }

        private static void RegisterUninstall(string installDir, string launcherExe, string uninstallExe)
        {
            try
            {
                int sizeKb = 95000;
                try
                {
                    long bytes = 0;
                    foreach (var f in Directory.GetFiles(installDir, "*", SearchOption.AllDirectories))
                    {
                        try { bytes += new FileInfo(f).Length; } catch { }
                    }
                    sizeKb = (int)Math.Max(1024, bytes / 1024);
                }
                catch { }

                using (var key = Registry.CurrentUser.CreateSubKey(Program.UninstallKeyPath))
                {
                    if (key == null) return;
                    key.SetValue("DisplayName", "YaCrossfade DJ Player", RegistryValueKind.String);
                    key.SetValue("DisplayVersion", Program.AppVersion, RegistryValueKind.String);
                    key.SetValue("Publisher", "YaCrossfade", RegistryValueKind.String);
                    key.SetValue("InstallLocation", installDir, RegistryValueKind.String);
                    key.SetValue("DisplayIcon", launcherExe, RegistryValueKind.String);
                    key.SetValue("UninstallString", "\"" + uninstallExe + "\"", RegistryValueKind.String);
                    key.SetValue("EstimatedSize", sizeKb, RegistryValueKind.DWord);
                    key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                    key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                }
            }
            catch { }
        }
    }

    class SetupForm : Form
    {
        private readonly Color BgRoot = Color.FromArgb(17, 19, 26);
        private readonly Color BgCard = Color.FromArgb(26, 29, 40);
        private readonly Color Gold = Color.FromArgb(255, 204, 0);
        private readonly Color TextMain = Color.FromArgb(243, 244, 248);
        private readonly Color TextMuted = Color.FromArgb(152, 160, 179);

        private TextBox _dirBox;
        private Button _browseBtn;
        private CheckBox _chkDesktop;
        private CheckBox _chkStartMenu;
        private CheckBox _chkLaunch;
        private ProgressBar _progressBar;
        private Label _statusLabel;
        private Button _installBtn;
        private Button _cancelBtn;
        private bool _installing;
        private bool _completed;
        private readonly bool _noReg;

        public SetupForm(string defaultDir, bool noStart, bool noShortcuts, bool noReg)
        {
            _noReg = noReg;
            Text = "Установка YaCrossfade DJ Player";
            ClientSize = new Size(520, 404);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            BackColor = BgRoot;
            ForeColor = TextMain;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);

            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            // Header panel
            var header = new Panel
            {
                Location = new Point(0, 0),
                Size = new Size(520, 86),
                BackColor = BgCard
            };
            var iconBox = new PictureBox
            {
                Location = new Point(22, 17),
                Size = new Size(52, 52),
                SizeMode = PictureBoxSizeMode.Zoom
            };
            try { if (Icon != null) iconBox.Image = new Icon(Icon, 64, 64).ToBitmap(); } catch { }

            var titleLbl = new Label
            {
                Text = "Установка YaCrossfade",
                Font = new Font("Segoe UI", 16f, FontStyle.Bold),
                ForeColor = TextMain,
                Location = new Point(88, 17),
                AutoSize = true
            };
            var subLbl = new Label
            {
                Text = "v" + Program.AppVersion + " · Банкетный DJ-плеер для Яндекс Музыки",
                Font = new Font("Segoe UI", 9.5f),
                ForeColor = Gold,
                Location = new Point(90, 48),
                AutoSize = true
            };
            header.Controls.Add(iconBox);
            header.Controls.Add(titleLbl);
            header.Controls.Add(subLbl);
            Controls.Add(header);

            // Description
            var descLbl = new Label
            {
                Text = "Автономный установщик: Node.js уже встроен, права администратора не требуются.\nВаши существующие сеты и настройки (папка data) сохранятся при обновлении.",
                ForeColor = TextMuted,
                Location = new Point(22, 102),
                Size = new Size(476, 40)
            };
            Controls.Add(descLbl);

            // Install dir
            var dirLbl = new Label
            {
                Text = "Папка установки:",
                ForeColor = TextMain,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                Location = new Point(22, 148),
                AutoSize = true
            };
            _dirBox = new TextBox
            {
                Text = defaultDir,
                Location = new Point(22, 172),
                Size = new Size(376, 28),
                BackColor = BgCard,
                ForeColor = TextMain,
                BorderStyle = BorderStyle.FixedSingle
            };
            _browseBtn = new Button
            {
                Text = "Обзор...",
                Location = new Point(406, 170),
                Size = new Size(92, 28),
                FlatStyle = FlatStyle.Flat,
                BackColor = BgCard,
                ForeColor = TextMain,
                Cursor = Cursors.Hand
            };
            _browseBtn.FlatAppearance.BorderColor = Color.FromArgb(65, 72, 92);
            _browseBtn.Click += (s, e) => BrowseFolder();

            Controls.Add(dirLbl);
            Controls.Add(_dirBox);
            Controls.Add(_browseBtn);

            // Options
            _chkDesktop = new CheckBox
            {
                Text = "Создать ярлык на Рабочем столе",
                Checked = !noShortcuts,
                Location = new Point(24, 214),
                AutoSize = true,
                ForeColor = TextMain
            };
            _chkStartMenu = new CheckBox
            {
                Text = "Добавить в меню «Пуск»",
                Checked = !noShortcuts,
                Location = new Point(24, 240),
                AutoSize = true,
                ForeColor = TextMain
            };
            _chkLaunch = new CheckBox
            {
                Text = "Запустить YaCrossfade после установки",
                Checked = !noStart,
                Location = new Point(24, 266),
                AutoSize = true,
                ForeColor = TextMain
            };
            Controls.Add(_chkDesktop);
            Controls.Add(_chkStartMenu);
            Controls.Add(_chkLaunch);

            // Progress
            _statusLabel = new Label
            {
                Text = "Готово к установке.",
                ForeColor = TextMuted,
                Location = new Point(22, 302),
                Size = new Size(476, 20)
            };
            _progressBar = new ProgressBar
            {
                Location = new Point(22, 324),
                Size = new Size(476, 18),
                Minimum = 0,
                Maximum = 100,
                Value = 0
            };
            Controls.Add(_statusLabel);
            Controls.Add(_progressBar);

            // Buttons
            _cancelBtn = new Button
            {
                Text = "Отмена",
                Location = new Point(276, 354),
                Size = new Size(102, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = BgCard,
                ForeColor = TextMain,
                Cursor = Cursors.Hand
            };
            _cancelBtn.FlatAppearance.BorderColor = Color.FromArgb(65, 72, 92);
            _cancelBtn.Click += (s, e) => Close();

            _installBtn = new Button
            {
                Text = "Установить",
                Location = new Point(386, 354),
                Size = new Size(112, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = Gold,
                ForeColor = Color.FromArgb(17, 18, 22),
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
                Cursor = Cursors.Hand
            };
            _installBtn.FlatAppearance.BorderSize = 0;
            _installBtn.Click += OnInstallClick;

            Controls.Add(_cancelBtn);
            Controls.Add(_installBtn);
            AcceptButton = _installBtn;
        }

        private void BrowseFolder()
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.Description = "Выберите папку для установки YaCrossfade";
                dlg.SelectedPath = _dirBox.Text;
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    _dirBox.Text = Path.Combine(dlg.SelectedPath, "YaCrossfade");
                }
            }
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            if (_completed)
            {
                if (_chkLaunch.Checked) InstallerCore.LaunchApp(_dirBox.Text.Trim());
                Close();
                return;
            }
            if (_installing) return;

            string targetDir = _dirBox.Text.Trim();
            if (string.IsNullOrEmpty(targetDir))
            {
                MessageBox.Show(this, "Укажите папку установки.", "YaCrossfade", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            _installing = true;
            _dirBox.Enabled = false;
            _browseBtn.Enabled = false;
            _chkDesktop.Enabled = false;
            _chkStartMenu.Enabled = false;
            _installBtn.Enabled = false;
            _cancelBtn.Enabled = false;

            bool desktop = _chkDesktop.Checked;
            bool startMenu = _chkStartMenu.Checked;
            bool reg = !_noReg;

            var thread = new Thread(() =>
            {
                try
                {
                    InstallerCore.Install(targetDir, desktop, startMenu, reg, (pct, msg) =>
                    {
                        BeginInvoke((Action)(() =>
                        {
                            _progressBar.Value = Math.Max(0, Math.Min(100, pct));
                            _statusLabel.Text = msg;
                        }));
                    });

                    BeginInvoke((Action)(() =>
                    {
                        _installing = false;
                        _completed = true;
                        _progressBar.Value = 100;
                        _statusLabel.ForeColor = Color.FromArgb(56, 217, 150);
                        _statusLabel.Text = "Установка завершена! Нажмите «Готово».";
                        _installBtn.Text = "Готово";
                        _installBtn.Enabled = true;
                    }));
                }
                catch (Exception ex)
                {
                    BeginInvoke((Action)(() =>
                    {
                        _installing = false;
                        _statusLabel.ForeColor = Color.FromArgb(255, 92, 114);
                        _statusLabel.Text = "Ошибка: " + ex.Message;
                        _dirBox.Enabled = true;
                        _browseBtn.Enabled = true;
                        _chkDesktop.Enabled = true;
                        _chkStartMenu.Enabled = true;
                        _installBtn.Enabled = true;
                        _cancelBtn.Enabled = true;
                        MessageBox.Show(this, "Ошибка установки:\n" + ex.Message, "Ошибка", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            }) { IsBackground = true };
            thread.Start();
        }
    }
}
