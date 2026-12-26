using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace YaCrossfadeAISetup
{
    static class Program
    {
        public const string AppVersion = "1.3.0";
        public const string PayloadResourceName = "YaCrossfadeAI.payload.zip";
        public const string UninstallKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\YaCrossfade";

        [STAThread]
        static int Main(string[] args)
        {
            bool silent = false;
            bool noStart = false;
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
                else if (arg.StartsWith("/DIR=", StringComparison.OrdinalIgnoreCase))
                {
                    customDir = arg.Substring(5).Trim().Trim('"');
                }
            }

            string defaultDir = !string.IsNullOrEmpty(customDir)
                ? customDir
                : DetectExistingInstallDir();

            if (silent)
            {
                try
                {
                    AiInstallerCore.Install(defaultDir, null);
                    if (!noStart) AiInstallerCore.LaunchApp(defaultDir);
                    return 0;
                }
                catch
                {
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupAiForm(defaultDir));
            return 0;
        }

        static string DetectExistingInstallDir()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(UninstallKeyPath))
                {
                    var loc = (key != null) ? (key.GetValue("InstallLocation") as string) : null;
                    if (!string.IsNullOrWhiteSpace(loc) && Directory.Exists(loc))
                        return loc;
                }
            }
            catch { }

            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "YaCrossfade"
            );
        }
    }

    static class AiInstallerCore
    {
        public static void Install(string installDir, Action<int, string> reportProgress)
        {
            if (string.IsNullOrWhiteSpace(installDir))
                throw new ArgumentException("Укажите папку, куда установлен YaCrossfade.");

            installDir = Path.GetFullPath(installDir.Trim());
            Report(reportProgress, 3, "Остановка запущенных процессов YaCrossfade...");
            KillProcessesInDir(installDir);
            Directory.CreateDirectory(installDir);

            Report(reportProgress, 8, "Распаковка Python 3.14, ONNX Runtime, FFmpeg и модели MDX-Net...");
            var asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(Program.PayloadResourceName))
            {
                if (stream == null)
                    throw new InvalidOperationException("Встроенный архив ИИ-модуля не найден.");

                using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    int total = Math.Max(1, archive.Entries.Count);
                    int done = 0;
                    string fullRoot = installDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;

                    foreach (var entry in archive.Entries)
                    {
                        string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (rel.StartsWith("data" + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                        {
                            done++;
                            continue;
                        }

                        string destPath = Path.GetFullPath(Path.Combine(installDir, rel));
                        if (!destPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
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
                        if (done % 40 == 0 || done == total)
                        {
                            int pct = 8 + (int)Math.Round(88.0 * done / total);
                            Report(reportProgress, pct, "Установка файлов ИИ-модуля... " + done + " / " + total);
                        }
                    }
                }
            }

            Report(reportProgress, 100, "Локальный ИИ-минус (MDX-Net) успешно установлен!");
        }

        public static void LaunchApp(string installDir)
        {
            string exe = Path.Combine(installDir, "YaCrossfade.exe");
            if (File.Exists(exe))
            {
                try
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = exe,
                        WorkingDirectory = installDir,
                        UseShellExecute = true,
                    });
                }
                catch { }
            }
        }

        static void KillProcessesInDir(string dir)
        {
            string prefix = dir.TrimEnd(Path.DirectorySeparatorChar).ToLowerInvariant();
            foreach (var name in new[] { "YaCrossfade", "node", "python" })
            {
                try
                {
                    foreach (var p in Process.GetProcessesByName(name))
                    {
                        try
                        {
                            string path = (p.MainModule != null) ? p.MainModule.FileName : null;
                            if (!string.IsNullOrEmpty(path) && path.ToLowerInvariant().StartsWith(prefix))
                            {
                                p.Kill();
                                p.WaitForExit(3000);
                            }
                        }
                        catch { }
                    }
                }
                catch { }
            }
        }

        static void Report(Action<int, string> cb, int pct, string msg)
        {
            if (cb != null) cb(Math.Max(0, Math.Min(100, pct)), msg);
        }
    }

    public class SetupAiForm : Form
    {
        private readonly Color bgDark = Color.FromArgb(14, 15, 22);
        private readonly Color cardBg = Color.FromArgb(24, 26, 36);
        private readonly Color gold = Color.FromArgb(255, 204, 51);
        private readonly Color textMain = Color.FromArgb(244, 245, 248);
        private readonly Color textMuted = Color.FromArgb(164, 170, 186);

        private TextBox txtDir;
        private Button btnBrowse;
        private CheckBox chkLaunch;
        private ProgressBar progressBar;
        private Label lblStatus;
        private Button btnInstall;
        private Button btnClose;
        private bool finished = false;
        private string installedDir;

        public SetupAiForm(string defaultDir)
        {
            installedDir = defaultDir;
            Text = "Установка модуля ИИ-Караоке (MDX-Net) — YaCrossfade v" + Program.AppVersion;
            ClientSize = new Size(540, 355);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = bgDark;
            ForeColor = textMain;
            Font = new Font("Segoe UI", 9.5f);

            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            var lblTitle = new Label
            {
                Text = "🤖 YaCrossfade — Локальный ИИ-минус (MDX-Net)",
                Font = new Font("Segoe UI", 13f, FontStyle.Bold),
                ForeColor = gold,
                Location = new Point(24, 20),
                Size = new Size(492, 28),
            };
            Controls.Add(lblTitle);

            var lblDesc = new Label
            {
                Text = "Автономная установка студийного удаления голоса (Python 3.14, ONNX Runtime, FFmpeg и модель UVR-MDX-NET-Inst_HQ_3). Интернет и установка Python не требуются. Ваши настройки и папка data/ не затрагиваются.",
                ForeColor = textMuted,
                Location = new Point(24, 54),
                Size = new Size(492, 54),
            };
            Controls.Add(lblDesc);

            var card = new Panel
            {
                BackColor = cardBg,
                Location = new Point(24, 114),
                Size = new Size(492, 88),
            };
            Controls.Add(card);

            var lblDir = new Label
            {
                Text = "Папка установленного YaCrossfade:",
                ForeColor = textMain,
                Font = new Font("Segoe UI", 9f, FontStyle.Bold),
                Location = new Point(14, 12),
                Size = new Size(460, 20),
            };
            card.Controls.Add(lblDir);

            txtDir = new TextBox
            {
                Text = defaultDir,
                Location = new Point(14, 38),
                Size = new Size(372, 26),
                BackColor = Color.FromArgb(14, 16, 24),
                ForeColor = textMain,
                BorderStyle = BorderStyle.FixedSingle,
            };
            card.Controls.Add(txtDir);

            btnBrowse = new Button
            {
                Text = "Обзор...",
                Location = new Point(394, 37),
                Size = new Size(84, 27),
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(40, 44, 60),
                ForeColor = textMain,
            };
            btnBrowse.FlatAppearance.BorderColor = Color.FromArgb(72, 78, 102);
            btnBrowse.Click += (s, e) =>
            {
                using (var dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "Выберите папку, куда установлен YaCrossfade";
                    if (Directory.Exists(txtDir.Text)) dlg.SelectedPath = txtDir.Text;
                    if (dlg.ShowDialog(this) == DialogResult.OK)
                        txtDir.Text = dlg.SelectedPath;
                }
            };
            card.Controls.Add(btnBrowse);

            chkLaunch = new CheckBox
            {
                Text = "Запустить YaCrossfade после установки",
                Checked = true,
                ForeColor = textMain,
                Location = new Point(26, 212),
                Size = new Size(460, 24),
            };
            Controls.Add(chkLaunch);

            progressBar = new ProgressBar
            {
                Location = new Point(24, 244),
                Size = new Size(492, 18),
                Minimum = 0,
                Maximum = 100,
                Value = 0,
            };
            Controls.Add(progressBar);

            lblStatus = new Label
            {
                Text = "Готов к установке (оптимизировано для CPU / Ryzen 7 3700X).",
                ForeColor = textMuted,
                Location = new Point(24, 268),
                Size = new Size(492, 22),
            };
            Controls.Add(lblStatus);

            btnInstall = new Button
            {
                Text = "Установить ИИ-модуль",
                Location = new Point(296, 300),
                Size = new Size(134, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = gold,
                ForeColor = Color.FromArgb(20, 14, 6),
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            };
            btnInstall.FlatAppearance.BorderSize = 0;
            btnInstall.Click += OnInstallClick;
            Controls.Add(btnInstall);

            btnClose = new Button
            {
                Text = "Отмена",
                Location = new Point(438, 300),
                Size = new Size(78, 34),
                FlatStyle = FlatStyle.Flat,
                BackColor = Color.FromArgb(36, 39, 52),
                ForeColor = textMain,
            };
            btnClose.FlatAppearance.BorderColor = Color.FromArgb(72, 78, 102);
            btnClose.Click += (s, e) => Close();
            Controls.Add(btnClose);
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            if (finished)
            {
                if (chkLaunch.Checked) AiInstallerCore.LaunchApp(installedDir);
                Close();
                return;
            }

            string targetDir = txtDir.Text.Trim();
            if (string.IsNullOrEmpty(targetDir))
            {
                MessageBox.Show(this, "Укажите папку установки YaCrossfade.", "Ошибка", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            installedDir = targetDir;
            btnInstall.Enabled = false;
            btnBrowse.Enabled = false;
            txtDir.Enabled = false;
            btnClose.Enabled = false;

            var t = new Thread(() =>
            {
                try
                {
                    AiInstallerCore.Install(targetDir, (pct, msg) =>
                    {
                        if (!IsDisposed)
                        {
                            BeginInvoke((Action)(() =>
                            {
                                progressBar.Value = pct;
                                lblStatus.Text = msg;
                            }));
                        }
                    });
                    if (!IsDisposed)
                    {
                        BeginInvoke((Action)(() =>
                        {
                            finished = true;
                            lblStatus.ForeColor = Color.FromArgb(80, 224, 152);
                            btnInstall.Text = "Готово";
                            btnInstall.Enabled = true;
                            btnClose.Text = "Закрыть";
                            btnClose.Enabled = true;
                        }));
                    }
                }
                catch (Exception ex)
                {
                    if (!IsDisposed)
                    {
                        BeginInvoke((Action)(() =>
                        {
                            lblStatus.ForeColor = Color.FromArgb(255, 118, 134);
                            lblStatus.Text = "Ошибка: " + ex.Message;
                            btnInstall.Enabled = true;
                            btnBrowse.Enabled = true;
                            txtDir.Enabled = true;
                            btnClose.Enabled = true;
                        }));
                    }
                }
            })
            { IsBackground = true };
            t.Start();
        }
    }
}
