using System;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

namespace MemoryHub.Desktop
{
    internal static class Program
    {
        private static string cachedWebView2Dir;

        [STAThread]
        private static int Main()
        {
            string appRoot = AppDomain.CurrentDomain.BaseDirectory;
            cachedWebView2Dir = Path.Combine(appRoot, "webview2");
            AppDomain.CurrentDomain.AssemblyResolve += ResolveWebView2Assembly;

            NativeMethods.TryEnablePerMonitorV2Dpi();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string portText = Environment.GetEnvironmentVariable("PORT");
            using (SingleInstanceManager singleInstance = SingleInstanceManager.Acquire(appRoot, portText))
            {
                if (!singleInstance.IsFirstInstance)
                {
                    singleInstance.SignalExistingInstance();
                    return 0;
                }

                Application.ThreadException += (sender, args) => ShowUnexpectedError(args.Exception);
                AppDomain.CurrentDomain.UnhandledException += (sender, args) =>
                {
                    Exception exception = args.ExceptionObject as Exception;
                    if (exception != null)
                    {
                        ShowUnexpectedError(exception);
                    }
                };

                using (TrayApplicationContext context = new TrayApplicationContext(appRoot, cachedWebView2Dir, singleInstance))
                {
                    Application.Run(context);
                    return context.ExitCode;
                }
            }
        }

        private static Assembly ResolveWebView2Assembly(object sender, ResolveEventArgs args)
        {
            string simpleName = new AssemblyName(args.Name).Name;
            if (!string.Equals(simpleName, "Microsoft.Web.WebView2.Core", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(simpleName, "Microsoft.Web.WebView2.WinForms", StringComparison.OrdinalIgnoreCase))
            {
                return null;
            }

            string candidate = Path.Combine(cachedWebView2Dir, simpleName + ".dll");
            if (!File.Exists(candidate))
            {
                return null;
            }
            return Assembly.LoadFrom(candidate);
        }

        private static void ShowUnexpectedError(Exception exception)
        {
            MessageBox.Show(
                "Memory Hub 遇到未预期错误。\n\n" + exception.Message,
                "Memory Hub",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }
}
