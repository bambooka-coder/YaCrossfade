using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

namespace YaCrossfadeUninstaller
{
    static class Program
    {
        private const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\YaCrossfade";

        [STAThread]
        static void Main(string[] args)
        {
            bool silent = false;
            foreach (var arg in args)
            {
                if (string.Equals(arg, "/S", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(arg, "/VERYSILENT", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
            }

            if (!silent)
            {
                var confirm = MessageBox.Show(
                    "Удалить YaCrossfade с компьютера?",
                    "Удаление YaCrossfade",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (confirm != DialogResult.Yes) return;
            }

            bool keepData = true;
            if (!silent)
            {
                var dataAnswer = MessageBox.Show(
                    "Сохранить ваши сеты, метки и настройки (папку data)?",
                    "Удаление YaCrossfade",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                keepData = (dataAnswer == DialogResult.Yes);
            }

            string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            KillProcessesInDir(appDir);

            // Remove shortcuts
            try
            {
                string desktopLnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                    "YaCrossfade.lnk"
                );
                if (File.Exists(desktopLnk)) File.Delete(desktopLnk);
            }
            catch { }

            try
            {
                string startMenuDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    "YaCrossfade"
                );
                if (Directory.Exists(startMenuDir)) Directory.Delete(startMenuDir, true);
            }
            catch { }

            // Remove Uninstall registry key
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false);
            }
            catch { }

            string selfPath = Application.ExecutablePath;

            if (keepData)
            {
                string[] dirsToDelete = { "server", "public", "node_modules", "runtime" };
                foreach (var d in dirsToDelete)
                {
                    string p = Path.Combine(appDir, d);
                    try { if (Directory.Exists(p)) Directory.Delete(p, true); } catch { }
                }
                string[] filesToDelete = { "package.json", "package-lock.json", "YaCrossfade.exe", "Запустить YaCrossfade.bat", ".gitignore" };
                foreach (var f in filesToDelete)
                {
                    string p = Path.Combine(appDir, f);
                    try { if (File.Exists(p)) File.Delete(p); } catch { }
                }
                ScheduleCmd("/c ping 127.0.0.1 -n 2 >nul & del /f /q \"" + selfPath + "\"");
            }
            else
            {
                ScheduleCmd("/c ping 127.0.0.1 -n 2 >nul & rmdir /s /q \"" + appDir + "\"");
            }

            if (!silent)
            {
                MessageBox.Show(
                    keepData
                        ? "YaCrossfade успешно удалён.\nВаши данные сохранены в папке:\n" + Path.Combine(appDir, "data")
                        : "YaCrossfade и все его файлы успешно удалены.",
                    "Удаление завершено",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
            }
        }

        private static void KillProcessesInDir(string dir)
        {
            string normalizedDir = dir.TrimEnd(Path.DirectorySeparatorChar).ToLowerInvariant() + Path.DirectorySeparatorChar;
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
                        if (!string.IsNullOrEmpty(exe) && exe.ToLowerInvariant().StartsWith(normalizedDir))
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

        private static void ScheduleCmd(string arguments)
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = arguments,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                });
            }
            catch { }
        }
    }
}
