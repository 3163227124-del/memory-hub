using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

namespace MemoryHub.Desktop
{
    internal sealed class SingleInstanceManager : IDisposable
    {
        private readonly Mutex mutex;
        private readonly EventWaitHandle wakeEvent;
        private readonly ManualResetEvent stopEvent;
        private readonly bool isFirstInstance;
        private readonly string wakeEventName;
        private Thread listenerThread;
        private bool ownsMutex;
        private bool disposed;

        internal event EventHandler ActivateRequested;

        private SingleInstanceManager(string instanceKey)
        {
            string mutexName = "Local\\MemoryHubDesktop_Mutex_" + instanceKey;
            wakeEventName = "Local\\MemoryHubDesktop_Wake_" + instanceKey;
            stopEvent = new ManualResetEvent(false);

            bool createdNew;
            mutex = new Mutex(true, mutexName, out createdNew);
            if (createdNew)
            {
                ownsMutex = true;
                isFirstInstance = true;
            }
            else
            {
                try
                {
                    if (mutex.WaitOne(0, false))
                    {
                        ownsMutex = true;
                        isFirstInstance = true;
                    }
                }
                catch (AbandonedMutexException)
                {
                    ownsMutex = true;
                    isFirstInstance = true;
                }
            }

            if (isFirstInstance)
            {
                bool eventCreated;
                wakeEvent = new EventWaitHandle(false, EventResetMode.AutoReset, wakeEventName, out eventCreated);
            }
        }

        internal bool IsFirstInstance
        {
            get { return isFirstInstance; }
        }

        internal static SingleInstanceManager Acquire(string appRoot, string portText)
        {
            string key = ComputeInstanceKey(appRoot, portText);
            return new SingleInstanceManager(key);
        }

        internal static string ComputeInstanceKey(string appRoot, string portText)
        {
            string normalizedRoot = Path.GetFullPath(appRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant();
            string effectivePort = string.IsNullOrEmpty(portText) ? "4177" : portText.Trim();
            string material = normalizedRoot + "|" + effectivePort;
            using (SHA256 sha = SHA256.Create())
            {
                byte[] digest = sha.ComputeHash(Encoding.UTF8.GetBytes(material));
                StringBuilder builder = new StringBuilder(16);
                for (int i = 0; i < 8; i++)
                {
                    builder.Append(digest[i].ToString("x2"));
                }
                return builder.ToString();
            }
        }

        internal void StartListening()
        {
            if (!isFirstInstance || listenerThread != null || wakeEvent == null)
            {
                return;
            }

            listenerThread = new Thread(ListenLoop);
            listenerThread.IsBackground = true;
            listenerThread.Name = "MemoryHubSingleInstanceListener";
            listenerThread.Start();
        }

        internal bool SignalExistingInstance()
        {
            NativeMethods.AllowSetForegroundWindow(NativeMethods.ASFW_ANY);
            for (int attempt = 0; attempt < 20; attempt++)
            {
                EventWaitHandle existing;
                if (EventWaitHandle.TryOpenExisting(wakeEventName, out existing))
                {
                    using (existing)
                    {
                        return existing.Set();
                    }
                }
                Thread.Sleep(100);
            }
            return false;
        }

        private void ListenLoop()
        {
            WaitHandle[] handles = new WaitHandle[] { stopEvent, wakeEvent };
            while (true)
            {
                int index = WaitHandle.WaitAny(handles);
                if (index == 0)
                {
                    break;
                }
                EventHandler handler = ActivateRequested;
                if (handler != null)
                {
                    handler(this, EventArgs.Empty);
                }
            }
        }

        public void Dispose()
        {
            if (disposed)
            {
                return;
            }
            disposed = true;

            stopEvent.Set();
            if (listenerThread != null)
            {
                listenerThread.Join(1000);
                listenerThread = null;
            }

            if (wakeEvent != null)
            {
                wakeEvent.Dispose();
            }

            stopEvent.Dispose();

            if (ownsMutex)
            {
                try
                {
                    mutex.ReleaseMutex();
                }
                catch (ApplicationException)
                {
                }
                ownsMutex = false;
            }

            mutex.Dispose();
        }
    }
}
