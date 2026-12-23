using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace MemoryHub.Desktop
{
    internal sealed class ServerStartResult
    {
        internal bool Success;
        internal Uri BaseUri;
        internal bool WasReused;
        internal string ErrorMessage;
    }

    internal sealed class ServerProcessManager : IDisposable
    {
        private static readonly Regex ReadyLinePattern = new Regex(
            @"^Memory Hub · (http://127\.0\.0\.1:([0-9]{1,5})/)\s*$",
            RegexOptions.Compiled | RegexOptions.CultureInvariant);

        private const int StartupTimeoutMs = 25000;
        private const int MaxDiagnosticChars = 4096;

        private readonly string appRoot;
        private readonly object syncLock = new object();
        private readonly StringBuilder stdoutTail = new StringBuilder();
        private readonly StringBuilder stderrTail = new StringBuilder();
        private readonly ManualResetEvent readyEvent = new ManualResetEvent(false);

        private Process launcherProcess;
        private IntPtr jobHandle = IntPtr.Zero;
        private bool jobAssigned;
        private bool stopping;
        private bool disposed;
        private bool readySignaled;
        private bool wasReused;
        private Uri readyUri;
        private string earlyFailureMessage;

        internal event Action<string> UnexpectedExit;

        internal ServerProcessManager(string appRoot)
        {
            this.appRoot = Path.GetFullPath(appRoot);
        }

        internal ServerStartResult StartAndWaitReady()
        {
            string nodePath = Path.Combine(appRoot, "runtime", "node.exe");
            string launchScriptPath = Path.Combine(appRoot, "scripts", "launch.mjs");

            if (!File.Exists(nodePath))
            {
                return Failure("未找到内置运行时 runtime\\node.exe。\n\n请完整解压 Memory Hub 便携包后再启动。\n检查路径 " + nodePath);
            }

            if (!File.Exists(launchScriptPath))
            {
                return Failure("未找到启动脚本 scripts\\launch.mjs。\n\n请完整解压 Memory Hub 便携包后再启动。\n检查路径 " + launchScriptPath);
            }

            ProcessStartInfo startInfo = new ProcessStartInfo();
            startInfo.FileName = nodePath;
            startInfo.Arguments = QuoteArgument(launchScriptPath);
            startInfo.WorkingDirectory = appRoot;
            startInfo.UseShellExecute = false;
            startInfo.CreateNoWindow = true;
            startInfo.RedirectStandardInput = true;
            startInfo.RedirectStandardOutput = true;
            startInfo.RedirectStandardError = true;
            startInfo.StandardOutputEncoding = new UTF8Encoding(false);
            startInfo.StandardErrorEncoding = new UTF8Encoding(false);
            startInfo.EnvironmentVariables["MH_NO_OPEN"] = "1";
            startInfo.EnvironmentVariables["MH_DESKTOP_PARENT"] = "1";

            Process process = new Process();
            process.StartInfo = startInfo;
            process.EnableRaisingEvents = true;
            process.OutputDataReceived += OnOutputDataReceived;
            process.ErrorDataReceived += OnErrorDataReceived;
            process.Exited += OnProcessExited;

            lock (syncLock)
            {
                if (disposed || stopping)
                {
                    process.Dispose();
                    return Failure("启动已取消。");
                }

                jobHandle = NativeMethods.CreateKillOnCloseJob();
                try
                {
                    if (!process.Start())
                    {
                        process.Dispose();
                        CloseJobHandle();
                        return Failure("无法启动内置 Node.js 进程。");
                    }
                }
                catch (Exception ex)
                {
                    process.Dispose();
                    CloseJobHandle();
                    return Failure("无法启动内置 Node.js 进程。\n\n" + ex.Message);
                }

                launcherProcess = process;
                if (jobHandle != IntPtr.Zero)
                {
                    try
                    {
                        jobAssigned = NativeMethods.AssignProcessToJobObject(jobHandle, process.Handle);
                    }
                    catch (InvalidOperationException)
                    {
                        jobAssigned = false;
                    }
                }
            }

            process.BeginOutputReadLine();
            process.BeginErrorReadLine();

            bool signaled = readyEvent.WaitOne(StartupTimeoutMs);
            lock (syncLock)
            {
                if (readySignaled && readyUri != null)
                {
                    ServerStartResult ok = new ServerStartResult();
                    ok.Success = true;
                    ok.BaseUri = readyUri;
                    ok.WasReused = wasReused;
                    return ok;
                }

                if (!signaled)
                {
                    string detail = BuildDiagnosticText();
                    TerminateOwnedTreeLocked();
                    return Failure(BuildTimeoutMessage(detail));
                }

                string failureText = earlyFailureMessage;
                if (string.IsNullOrEmpty(failureText))
                {
                    failureText = BuildDiagnosticText();
                }
                return Failure(string.IsNullOrEmpty(failureText) ? "Memory Hub 服务在就绪前退出。" : failureText);
            }
        }

        private void OnOutputDataReceived(object sender, DataReceivedEventArgs e)
        {
            if (e.Data == null)
            {
                return;
            }

            lock (syncLock)
            {
                AppendTail(stdoutTail, e.Data);
                if (e.Data.IndexOf("已复用运行中的 Memory Hub", StringComparison.Ordinal) >= 0)
                {
                    wasReused = true;
                }

                if (!readySignaled)
                {
                    Uri parsedUri;
                    if (TryParseReadyUrl(e.Data, out parsedUri))
                    {
                        readyUri = parsedUri;
                        readySignaled = true;
                        readyEvent.Set();
                    }
                }
            }
        }

        private void OnErrorDataReceived(object sender, DataReceivedEventArgs e)
        {
            if (e.Data == null)
            {
                return;
            }

            lock (syncLock)
            {
                AppendTail(stderrTail, e.Data);
            }
        }

        private void OnProcessExited(object sender, EventArgs e)
        {
            Action<string> unexpectedHandler = null;
            string unexpectedMessage = null;
            Process exitedProcess = sender as Process;
            int exitCode = -1;
            if (exitedProcess != null)
            {
                try
                {
                    exitCode = exitedProcess.ExitCode;
                }
                catch (InvalidOperationException)
                {
                }
            }

            lock (syncLock)
            {
                if (stopping || disposed)
                {
                    readyEvent.Set();
                    return;
                }

                if (!readySignaled)
                {
                    string detail = BuildDiagnosticText();
                    earlyFailureMessage = string.IsNullOrEmpty(detail)
                        ? "Memory Hub 服务启动失败（退出码 " + exitCode + "）。"
                        : detail;
                    readyEvent.Set();
                    return;
                }

                if (!wasReused && exitCode != 0)
                {
                    string detail = BuildDiagnosticText();
                    unexpectedMessage = string.IsNullOrEmpty(detail)
                        ? "Memory Hub 本机服务已意外退出（退出码 " + exitCode + "）。"
                        : "Memory Hub 本机服务已意外退出（退出码 " + exitCode + "）。\n\n" + detail;
                    unexpectedHandler = UnexpectedExit;
                }
            }

            if (unexpectedHandler != null)
            {
                unexpectedHandler(unexpectedMessage);
            }
        }

        internal static bool TryParseReadyUrl(string line, out Uri uri)
        {
            uri = null;
            if (string.IsNullOrEmpty(line))
            {
                return false;
            }

            Match match = ReadyLinePattern.Match(line);
            if (!match.Success)
            {
                return false;
            }

            int port;
            if (!int.TryParse(match.Groups[2].Value, out port) || port < 1 || port > 65535)
            {
                return false;
            }

            Uri candidate;
            if (!Uri.TryCreate(match.Groups[1].Value, UriKind.Absolute, out candidate))
            {
                return false;
            }

            if (!string.Equals(candidate.Scheme, "http", StringComparison.OrdinalIgnoreCase) ||
                !string.Equals(candidate.Host, "127.0.0.1", StringComparison.Ordinal) ||
                candidate.Port != port ||
                !string.IsNullOrEmpty(candidate.UserInfo) ||
                !string.Equals(candidate.AbsolutePath, "/", StringComparison.Ordinal))
            {
                return false;
            }

            uri = candidate;
            return true;
        }

        private string BuildDiagnosticText()
        {
            string err = stderrTail.ToString().Trim();
            if (!string.IsNullOrEmpty(err))
            {
                return err;
            }
            return stdoutTail.ToString().Trim();
        }

        private static string BuildTimeoutMessage(string detail)
        {
            if (string.IsNullOrEmpty(detail))
            {
                return "等待 Memory Hub 本机服务就绪超时。\n\n已停止本次启动进程。请检查端口是否被占用，或稍后重试。";
            }
            return "等待 Memory Hub 本机服务就绪超时。\n\n已停止本次启动进程。\n" + detail;
        }

        private static void AppendTail(StringBuilder builder, string line)
        {
            if (builder.Length > 0)
            {
                builder.AppendLine();
            }
            builder.Append(line);
            if (builder.Length > MaxDiagnosticChars)
            {
                builder.Remove(0, builder.Length - MaxDiagnosticChars);
            }
        }

        internal void Stop()
        {
            Process process;
            lock (syncLock)
            {
                stopping = true;
                process = wasReused ? null : launcherProcess;
                readyEvent.Set();
            }
            if (process != null)
            {
                try
                {
                    process.StandardInput.Close();
                    process.WaitForExit(4500);
                }
                catch (IOException) { }
                catch (InvalidOperationException) { }
            }
            lock (syncLock)
            {
                if (process != null) TerminateOwnedTreeLocked();
                CloseJobHandle();
            }
        }

        private void TerminateOwnedTreeLocked()
        {
            Process process = launcherProcess;
            if (process == null)
            {
                CloseJobHandle();
                return;
            }

            bool hasExited = true;
            try
            {
                hasExited = process.HasExited;
            }
            catch (InvalidOperationException)
            {
                hasExited = true;
            }

            if (!hasExited)
            {
                if (jobHandle != IntPtr.Zero && jobAssigned)
                {
                    NativeMethods.TerminateJobObject(jobHandle, 0);
                }
                else
                {
                    RunTaskkillTree(process.Id);
                }

                try
                {
                    process.WaitForExit(3000);
                }
                catch (InvalidOperationException)
                {
                }
            }

            CloseJobHandle();
        }

        private static void RunTaskkillTree(int pid)
        {
            try
            {
                ProcessStartInfo killInfo = new ProcessStartInfo();
                killInfo.FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe");
                killInfo.Arguments = "/T /F /PID " + pid;
                killInfo.UseShellExecute = false;
                killInfo.CreateNoWindow = true;
                using (Process killer = Process.Start(killInfo))
                {
                    if (killer != null)
                    {
                        killer.WaitForExit(3000);
                    }
                }
            }
            catch (Exception)
            {
            }
        }

        private void CloseJobHandle()
        {
            if (jobHandle != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(jobHandle);
                jobHandle = IntPtr.Zero;
                jobAssigned = false;
            }
        }

        private static ServerStartResult Failure(string message)
        {
            ServerStartResult result = new ServerStartResult();
            result.Success = false;
            result.ErrorMessage = message;
            return result;
        }

        private static string QuoteArgument(string value)
        {
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }

        public void Dispose()
        {
            lock (syncLock)
            {
                if (disposed)
                {
                    return;
                }
                disposed = true;
                stopping = true;
                if (!wasReused)
                {
                    TerminateOwnedTreeLocked();
                }
                CloseJobHandle();
                if (launcherProcess != null)
                {
                    launcherProcess.OutputDataReceived -= OnOutputDataReceived;
                    launcherProcess.ErrorDataReceived -= OnErrorDataReceived;
                    launcherProcess.Exited -= OnProcessExited;
                    launcherProcess.Dispose();
                    launcherProcess = null;
                }
                readyEvent.Set();
                readyEvent.Dispose();
            }
        }
    }
}
