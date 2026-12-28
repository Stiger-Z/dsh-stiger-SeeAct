// KbServiceHost.cs —— 票 12：SeeAct 知识服务的 Windows 服务宿主。
//
// 只做一件事：用 Windows 服务控制管理器（SCM）的生命周期（ServiceBase）监管一个真实的
// `node app\bin\kb-mcp.mjs serve --data ... --host ... --port ...` 子进程。
//   · 依赖 .NET Framework 4.8（Windows 10/11 自带），不依赖 DSH、独立版、知识工坊或用户登录；
//   · 数据目录、监听地址/端口来自 %ProgramData%\SeeAct\KnowledgeService\service.json；
//   · 初始化只走 kb-mcp admin init（交互/stdin 口令），本宿主没有任何初始化/建账号/建会话入口；
//   · 安装（register）默认 Start=Manual，不启动服务、不初始化数据目录；
//   · 运行状态、版本、数据目录、监听地址端口与启停结果通过 `status --json` 交给本机服务管理；
//   · 停止：SCM 的停止信号在 Windows 上送不到 Node，宿主经子进程标准输入写 `shutdown` 行，
//     走 kb-mcp serve 的优雅关闭路径；超时再强制结束进程；
//   · 日志在配置目录的 logs\KbServiceHost.log，写入前脱敏（口令/令牌/会话原文不落日志），
//     按 2 MB 轮转，保留 3 份。
//
// 用 C# 5 语法（系统自带的 .NET Framework 4.x csc 编译），不要用 `$""`、`?.`、`nameof` 等新语法。

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace SeeAct.KnowledgeService
{
    internal sealed class HostError : Exception
    {
        public string Code;
        public Dictionary<string, object> Extra;

        public HostError(string code, string message)
            : base(message)
        {
            Code = code;
        }

        public HostError(string code, string message, Dictionary<string, object> extra)
            : base(message)
        {
            Code = code;
            Extra = extra;
        }
    }

    internal static class HostInfo
    {
        public const string HostVersion = "1.0.1";
        public const string ProductName = "SeeAct 知识服务";
        public const string DefaultServiceName = "SeeActKnowledgeService";
        public const string MarkerKey = @"Software\SeeAct\KnowledgeService";
        public const int DefaultReadyTimeoutMs = 30000;
        public const int DefaultStopTimeoutMs = 10000;
    }

    internal static class Json
    {
        public static string Encode(object value)
        {
            JavaScriptSerializer serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = int.MaxValue;
            return serializer.Serialize(value);
        }

        public static string EncodeString(string value)
        {
            return Encode(value ?? string.Empty);
        }
    }

    internal sealed class HostConfig
    {
        public string ConfigPath;
        public string HostDir;
        public string DataDir;
        public string Host;
        public int Port;
        public string NodePath;
        public string AppPath;
        public string ServiceName;
        public int ReadyTimeoutMs;
        public int StopTimeoutMs;
        public string RawDataDir;
        public string RawNodePath;
        public string RawAppPath;

        public static string DefaultConfigPath()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                "SeeAct", "KnowledgeService", "service.json");
        }

        public static HostConfig Load(string configPath)
        {
            string hostDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string configFile = string.IsNullOrEmpty(configPath) ? DefaultConfigPath() : Path.GetFullPath(configPath);
            HostConfig cfg = new HostConfig();
            cfg.ConfigPath = configFile;
            cfg.HostDir = hostDir;

            Dictionary<string, object> raw = null;
            if (File.Exists(configFile))
            {
                try
                {
                    raw = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(configFile, Encoding.UTF8)) as Dictionary<string, object>;
                }
                catch (Exception ex)
                {
                    throw new HostError("KB_SERVICE_CONFIG_INVALID", "服务配置文件无法解析：" + configFile + "（" + ex.Message + "）");
                }
                if (raw == null)
                {
                    throw new HostError("KB_SERVICE_CONFIG_INVALID", "服务配置文件不是 JSON 对象：" + configFile);
                }
            }

            cfg.RawDataDir = GetString(raw, "dataDir", "data");
            cfg.RawNodePath = GetString(raw, "nodePath", Path.Combine("runtime", "node.exe"));
            cfg.RawAppPath = GetString(raw, "appPath", Path.Combine("app", "bin", "kb-mcp.mjs"));
            cfg.Host = GetString(raw, "host", "127.0.0.1");
            cfg.Port = GetInt(raw, "port", 8730);
            cfg.ServiceName = GetString(raw, "serviceName", HostInfo.DefaultServiceName);
            cfg.ReadyTimeoutMs = GetInt(raw, "readyTimeoutMs", HostInfo.DefaultReadyTimeoutMs);
            cfg.StopTimeoutMs = GetInt(raw, "stopTimeoutMs", HostInfo.DefaultStopTimeoutMs);
            cfg.ResolvePaths();
            Validate(cfg);
            return cfg;
        }

        public void ResolvePaths()
        {
            string configDir = Path.GetDirectoryName(ConfigPath);
            if (string.IsNullOrEmpty(configDir)) configDir = HostDir;
            DataDir = ResolvePath(RawDataDir, configDir);
            NodePath = ResolvePath(RawNodePath, HostDir);
            AppPath = ResolvePath(RawAppPath, HostDir);
        }

        private static string ResolvePath(string value, string baseDir)
        {
            string v = (value ?? string.Empty).Trim();
            if (v.Length == 0) return baseDir;
            if (Path.IsPathRooted(v)) return Path.GetFullPath(v);
            return Path.GetFullPath(Path.Combine(baseDir, v));
        }

        private static void Validate(HostConfig cfg)
        {
            if (cfg.Port < 1 || cfg.Port > 65535)
            {
                throw new HostError("KB_SERVICE_CONFIG_INVALID", "配置里的 port 必须在 1–65535 之间（读到 " + cfg.Port + "）");
            }
            if (cfg.ReadyTimeoutMs < 100) cfg.ReadyTimeoutMs = 100;
            if (cfg.StopTimeoutMs < 100) cfg.StopTimeoutMs = 100;
            if (string.IsNullOrEmpty(cfg.Host)) cfg.Host = "127.0.0.1";
            if (string.IsNullOrEmpty(cfg.ServiceName)) cfg.ServiceName = HostInfo.DefaultServiceName;
        }

        private static string GetString(Dictionary<string, object> raw, string key, string fallback)
        {
            if (raw == null) return fallback;
            object value;
            if (!raw.TryGetValue(key, out value) || value == null) return fallback;
            string text = Convert.ToString(value, CultureInfo.InvariantCulture);
            return string.IsNullOrEmpty(text) ? fallback : text;
        }

        private static int GetInt(Dictionary<string, object> raw, string key, int fallback)
        {
            if (raw == null) return fallback;
            object value;
            if (!raw.TryGetValue(key, out value) || value == null) return fallback;
            int parsed;
            if (int.TryParse(Convert.ToString(value, CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed))
            {
                return parsed;
            }
            throw new HostError("KB_SERVICE_CONFIG_INVALID", "配置里的 " + key + " 不是整数");
        }

        public void Save()
        {
            string dir = Path.GetDirectoryName(ConfigPath);
            if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir)) Directory.CreateDirectory(dir);
            StringBuilder sb = new StringBuilder();
            sb.Append("{\r\n");
            sb.Append("  \"dataDir\": ").Append(Json.EncodeString(RawDataDir)).Append(",\r\n");
            sb.Append("  \"host\": ").Append(Json.EncodeString(Host)).Append(",\r\n");
            sb.Append("  \"port\": ").Append(Port.ToString(CultureInfo.InvariantCulture)).Append(",\r\n");
            sb.Append("  \"nodePath\": ").Append(Json.EncodeString(RawNodePath)).Append(",\r\n");
            sb.Append("  \"appPath\": ").Append(Json.EncodeString(RawAppPath)).Append(",\r\n");
            sb.Append("  \"serviceName\": ").Append(Json.EncodeString(ServiceName)).Append(",\r\n");
            sb.Append("  \"readyTimeoutMs\": ").Append(ReadyTimeoutMs.ToString(CultureInfo.InvariantCulture)).Append(",\r\n");
            sb.Append("  \"stopTimeoutMs\": ").Append(StopTimeoutMs.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
            sb.Append("}\r\n");
            string tmp = ConfigPath + ".tmp";
            File.WriteAllText(tmp, sb.ToString(), new UTF8Encoding(false));
            if (File.Exists(ConfigPath)) File.Replace(tmp, ConfigPath, null);
            else File.Move(tmp, ConfigPath);
        }

        public bool Exists()
        {
            return File.Exists(ConfigPath);
        }

        public string LogDir
        {
            get
            {
                string configDir = Path.GetDirectoryName(ConfigPath);
                if (string.IsNullOrEmpty(configDir)) configDir = HostDir;
                return Path.Combine(configDir, "logs");
            }
        }

        public Dictionary<string, object> Describe()
        {
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["configPath"] = ConfigPath;
            map["configExists"] = Exists();
            map["dataDir"] = DataDir;
            map["host"] = Host;
            map["port"] = Port;
            map["nodePath"] = NodePath;
            map["appPath"] = AppPath;
            map["serviceName"] = ServiceName;
            map["readyTimeoutMs"] = ReadyTimeoutMs;
            map["stopTimeoutMs"] = StopTimeoutMs;
            return map;
        }

        /// <summary>数据目录是否已初始化：config.json 存在且 admins.json 至少有一个管理员（与 accounts.isServiceInitialized 同口径）。</summary>
        public static bool IsInitializedLocal(string dataDir)
        {
            try
            {
                if (!File.Exists(Path.Combine(dataDir, "config.json"))) return false;
                string adminsFile = Path.Combine(dataDir, "admins.json");
                if (!File.Exists(adminsFile)) return false;
                object parsed = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(adminsFile, Encoding.UTF8));
                Dictionary<string, object> doc = parsed as Dictionary<string, object>;
                if (doc == null) return false;
                object listObj;
                if (!doc.TryGetValue("admins", out listObj) || listObj == null) return false;
                if (listObj is string) return false;
                System.Collections.IEnumerable list = listObj as System.Collections.IEnumerable;
                if (list == null) return false;
                foreach (object item in list)
                {
                    Dictionary<string, object> admin = item as Dictionary<string, object>;
                    if (admin == null) continue;
                    object username;
                    if (admin.TryGetValue("username", out username) && !string.IsNullOrEmpty(Convert.ToString(username, CultureInfo.InvariantCulture)))
                    {
                        return true;
                    }
                }
            }
            catch
            {
                // 读不到/坏了都按未初始化处理：绝不因为猜测而报告可用。
            }
            return false;
        }
    }

    internal sealed class HostLogger
    {
        private readonly string _dir;
        private readonly string _file;
        private readonly object _gate = new object();
        private static readonly Regex[] Patterns = new Regex[]
        {
            new Regex(@"(?im)(authorization\s*[:=]\s*).+$", RegexOptions.CultureInvariant),
            new Regex(@"(?im)(\b(?:password|passwd|pwd|secret|sessionToken|adminToken|changeToken|token|session)\b\s*[""']?\s*[:=]\s*).+$", RegexOptions.CultureInvariant),
            new Regex(@"(?i)(\bbearer\s+)[A-Za-z0-9._~+/=\-]+", RegexOptions.CultureInvariant),
            new Regex(@"\b(?:kbt_|kba_|kbas_|kbcp_|kbu_|kb_)[A-Za-z0-9_\-]+", RegexOptions.CultureInvariant),
            new Regex(@"(?i)(\b(?:x-admin-token|x-auth-token)\s*[:=]\s*).+$", RegexOptions.CultureInvariant)
        };

        public HostLogger(string dir)
        {
            _dir = dir;
            _file = Path.Combine(dir, "KbServiceHost.log");
        }

        public void Log(string level, string message)
        {
            try
            {
                lock (_gate)
                {
                    if (!Directory.Exists(_dir)) Directory.CreateDirectory(_dir);
                    RotateIfNeeded();
                    string line = string.Format(
                        CultureInfo.InvariantCulture,
                        "{0:yyyy-MM-ddTHH:mm:ss.fffzzz} [{1}] {2}\r\n",
                        DateTimeOffset.Now,
                        level,
                        Redact(message ?? string.Empty));
                    File.AppendAllText(_file, line, new UTF8Encoding(false));
                }
            }
            catch
            {
                // 日志失败不能拖垮服务本身。
            }
        }

        private void RotateIfNeeded()
        {
            if (!File.Exists(_file)) return;
            FileInfo info = new FileInfo(_file);
            if (info.Length < 2 * 1024 * 1024) return;
            string oldest = _file + ".3";
            if (File.Exists(oldest)) File.Delete(oldest);
            for (int i = 2; i >= 1; i--)
            {
                string from = _file + "." + i.ToString(CultureInfo.InvariantCulture);
                string to = _file + "." + (i + 1).ToString(CultureInfo.InvariantCulture);
                if (File.Exists(from)) File.Move(from, to);
            }
            File.Move(_file, _file + ".1");
        }

        public static string Redact(string text)
        {
            string result = text ?? string.Empty;
            for (int i = 0; i < Patterns.Length; i++)
            {
                result = Patterns[i].Replace(result, "$1[REDACTED]");
            }
            return result;
        }
    }

    // 子进程作业对象：宿主退出/被终止时，Windows 自动结束里面的 Node 子进程，
    // 避免 SCM 重启服务时旧进程还占着监听端口。
    internal static class ChildJob
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        public static IntPtr CreateFor(Process process)
        {
            IntPtr job = IntPtr.Zero;
            try
            {
                job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return IntPtr.Zero;
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(info, buffer, false);
                    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)size))
                    {
                        CloseHandle(job);
                        return IntPtr.Zero;
                    }
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
                if (!AssignProcessToJobObject(job, process.Handle))
                {
                    CloseHandle(job);
                    return IntPtr.Zero;
                }
                return job;
            }
            catch
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                return IntPtr.Zero;
            }
        }

        public static void Release(IntPtr job)
        {
            if (job != IntPtr.Zero)
            {
                try { CloseHandle(job); } catch { }
            }
        }
    }

    internal sealed class HostOrchestrator
    {
        private readonly HostConfig _cfg;
        private readonly HostLogger _logger;
        private readonly ManualResetEvent _readyEvent = new ManualResetEvent(false);
        private readonly ManualResetEvent _exitedEvent = new ManualResetEvent(false);
        private readonly object _gate = new object();
        private readonly StringBuilder _errTail = new StringBuilder();
        private Process _child;
        private IntPtr _job = IntPtr.Zero;
        private string _url = string.Empty;
        private bool _stopping;
        private bool _started;
        public Action<string> UnexpectedExit;

        public HostOrchestrator(HostConfig cfg, HostLogger logger)
        {
            _cfg = cfg;
            _logger = logger;
        }

        public bool Started
        {
            get { lock (_gate) { return _started; } }
        }

        public string Url
        {
            get { lock (_gate) { return _url; } }
        }

        public int ChildPid
        {
            get
            {
                Process p;
                lock (_gate) { p = _child; }
                try { return p != null ? p.Id : 0; } catch { return 0; }
            }
        }

        public bool IsChildAlive
        {
            get
            {
                Process p;
                lock (_gate) { p = _child; }
                if (p == null) return false;
                try { return !p.HasExited; } catch { return false; }
            }
        }

        private static string QuoteArg(string value)
        {
            string s = value ?? string.Empty;
            if (s.Length > 0 && s.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return s;
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '\\')
                {
                    backslashes++;
                    sb.Append(c);
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    sb.Append(c);
                    backslashes = 0;
                }
            }
            sb.Append('\\', backslashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        public string Start()
        {
            if (!File.Exists(_cfg.NodePath))
            {
                throw new HostError("KB_SERVICE_NODE_MISSING", "找不到服务运行时 node.exe：" + _cfg.NodePath);
            }
            if (!File.Exists(_cfg.AppPath))
            {
                throw new HostError("KB_SERVICE_APP_MISSING", "找不到知识服务本体：" + _cfg.AppPath);
            }
            if (!HostConfig.IsInitializedLocal(_cfg.DataDir))
            {
                throw new HostError(
                    "KB_NOT_INITIALIZED",
                    "知识服务数据目录还没初始化：请在本机用 kb-mcp admin init（口令只经交互/标准输入）初始化后再启动服务。");
            }

            string arguments = QuoteArg(_cfg.AppPath)
                + " serve --data " + QuoteArg(_cfg.DataDir)
                + " --host " + QuoteArg(_cfg.Host)
                + " --port " + _cfg.Port.ToString(CultureInfo.InvariantCulture);
            _logger.Log("info", "启动知识服务子进程：" + _cfg.NodePath + " " + arguments);

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = _cfg.NodePath;
            psi.Arguments = arguments;
            psi.WorkingDirectory = Path.GetDirectoryName(_cfg.AppPath);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.WindowStyle = ProcessWindowStyle.Hidden;

            Process child = new Process();
            child.StartInfo = psi;
            child.EnableRaisingEvents = true;
            child.Exited += OnChildExited;
            lock (_gate)
            {
                _child = child;
                _stopping = false;
            }
            try
            {
                child.Start();
            }
            catch (Exception ex)
            {
                throw new HostError("KB_SERVICE_CHILD_START_FAILED", "无法启动知识服务子进程：" + ex.Message);
            }
            _job = ChildJob.CreateFor(child);

            Thread outThread = new Thread(ReadStdout);
            outThread.IsBackground = true;
            outThread.Name = "kb-stdout";
            outThread.Start();
            Thread errThread = new Thread(ReadStderr);
            errThread.IsBackground = true;
            errThread.Name = "kb-stderr";
            errThread.Start();

            WaitHandle[] waits = new WaitHandle[] { _readyEvent, _exitedEvent };
            int index = WaitHandle.WaitAny(waits, _cfg.ReadyTimeoutMs);
            if (index == WaitHandle.WaitTimeout)
            {
                ForceStopChild();
                throw new HostError("KB_SERVICE_START_TIMEOUT", "知识服务子进程在 " + _cfg.ReadyTimeoutMs + " ms 内没有报告监听就绪。");
            }
            if (index == 1)
            {
                throw new HostError(
                    "KB_SERVICE_CHILD_EXITED",
                    "知识服务子进程提前退出（exit " + ExitCodeText() + "）：" + ErrorTail());
            }
            bool exited = false;
            try { exited = child.HasExited; } catch { }
            if (exited)
            {
                throw new HostError(
                    "KB_SERVICE_CHILD_EXITED",
                    "知识服务子进程在就绪后立刻退出（exit " + ExitCodeText() + "）：" + ErrorTail());
            }
            lock (_gate) { _started = true; }
            WriteRuntimeState();
            _logger.Log("info", "知识服务就绪：" + Url);
            return Url;
        }

        private void ReadStdout()
        {
            Process child;
            lock (_gate) { child = _child; }
            if (child == null) return;
            try
            {
                string line;
                while ((line = child.StandardOutput.ReadLine()) != null)
                {
                    _logger.Log("stdout", line);
                    Match match = Regex.Match(line, @"kb-mcp listening on (http://\S+)");
                    if (match.Success)
                    {
                        lock (_gate) { _url = match.Groups[1].Value; }
                        _readyEvent.Set();
                    }
                }
            }
            catch { }
        }

        private void ReadStderr()
        {
            Process child;
            lock (_gate) { child = _child; }
            if (child == null) return;
            try
            {
                string line;
                while ((line = child.StandardError.ReadLine()) != null)
                {
                    _logger.Log("stderr", line);
                    lock (_gate)
                    {
                        _errTail.AppendLine(line);
                        if (_errTail.Length > 4000) _errTail.Remove(0, _errTail.Length - 4000);
                    }
                }
            }
            catch { }
        }

        private string ErrorTail()
        {
            lock (_gate)
            {
                string text = _errTail.ToString().Trim();
                return text.Length > 1200 ? text.Substring(text.Length - 1200) : text;
            }
        }

        private string ExitCodeText()
        {
            Process p;
            lock (_gate) { p = _child; }
            try { return p != null ? p.ExitCode.ToString(CultureInfo.InvariantCulture) : "?"; }
            catch { return "?"; }
        }

        private void OnChildExited(object sender, EventArgs e)
        {
            _exitedEvent.Set();
            bool expected;
            lock (_gate) { expected = _stopping; }
            string tail = ErrorTail();
            if (expected)
            {
                _logger.Log("info", "知识服务子进程已停止（exit " + ExitCodeText() + "）");
                return;
            }
            string message = "知识服务子进程意外退出（exit " + ExitCodeText() + "）" + (tail.Length > 0 ? "：" + tail : string.Empty);
            _logger.Log("error", message);
            Action<string> handler = UnexpectedExit;
            if (handler != null)
            {
                try { handler(message); } catch { }
            }
        }

        public void Stop()
        {
            Process child;
            lock (_gate)
            {
                child = _child;
                _stopping = true;
            }
            if (child == null) return;
            bool alive = false;
            try { alive = !child.HasExited; } catch { }
            if (alive)
            {
                try
                {
                    child.StandardInput.WriteLine("shutdown");
                    child.StandardInput.Flush();
                }
                catch (Exception ex)
                {
                    _logger.Log("warn", "向子进程发送 shutdown 失败：" + ex.Message);
                }
                if (!_exitedEvent.WaitOne(_cfg.StopTimeoutMs))
                {
                    _logger.Log("warn", "知识服务子进程未在 " + _cfg.StopTimeoutMs + " ms 内优雅退出，强制结束。");
                    ForceStopChild();
                }
            }
            try { child.WaitForExit(3000); } catch { }
            _readyEvent.Reset();
            _exitedEvent.Reset();
            DeleteRuntimeState();
            lock (_gate) { _started = false; }
            _logger.Log("info", "知识服务已停止");
            ChildJob.Release(_job);
            _job = IntPtr.Zero;
        }

        private void ForceStopChild()
        {
            Process p;
            lock (_gate) { p = _child; }
            if (p == null) return;
            try
            {
                if (!p.HasExited) p.Kill();
            }
            catch { }
            try { p.WaitForExit(3000); } catch { }
        }

        private void WriteRuntimeState()
        {
            try
            {
                string dir = Path.Combine(Path.GetDirectoryName(_cfg.ConfigPath), "runtime");
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                Dictionary<string, object> state = new Dictionary<string, object>();
                state["state"] = "running";
                state["pid"] = ChildPid;
                state["url"] = Url;
                state["host"] = _cfg.Host;
                state["port"] = _cfg.Port;
                state["dataDir"] = _cfg.DataDir;
                state["version"] = HostInfo.HostVersion;
                state["startedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                string file = Path.Combine(dir, "host-state.json");
                string tmp = file + ".tmp";
                File.WriteAllText(tmp, Json.Encode(state), new UTF8Encoding(false));
                if (File.Exists(file)) File.Replace(tmp, file, null);
                else File.Move(tmp, file);
            }
            catch (Exception ex)
            {
                _logger.Log("warn", "写运行状态文件失败：" + ex.Message);
            }
        }

        private void DeleteRuntimeState()
        {
            try
            {
                string file = Path.Combine(Path.GetDirectoryName(_cfg.ConfigPath), "runtime", "host-state.json");
                if (File.Exists(file)) File.Delete(file);
            }
            catch { }
        }
    }

    internal static class ScmNative
    {
        public const uint SC_MANAGER_ALL_ACCESS = 0xF003F;
        public const uint SERVICE_ALL_ACCESS = 0xF01FF;
        public const uint SERVICE_NO_CHANGE = 0xFFFFFFFF;
        public const uint SERVICE_WIN32_OWN_PROCESS = 0x10;
        public const uint SERVICE_AUTO_START = 0x2;
        public const uint SERVICE_DEMAND_START = 0x3;
        public const uint SERVICE_DISABLED = 0x4;
        public const uint SERVICE_ERROR_NORMAL = 0x1;
        public const uint SERVICE_CONFIG_DESCRIPTION = 1;
        public const uint SERVICE_CONFIG_FAILURE_ACTIONS = 2;

        [StructLayout(LayoutKind.Sequential)]
        private struct SC_ACTION
        {
            public uint Type;
            public uint Delay;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SERVICE_FAILURE_ACTIONS
        {
            public uint dwResetPeriod;
            public IntPtr lpRebootMsg;
            public IntPtr lpCommand;
            public uint cActions;
            public IntPtr lpsaActions;
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr OpenSCManager(string lpMachineName, string lpDatabaseName, uint dwDesiredAccess);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr OpenService(IntPtr hSCManager, string lpServiceName, uint dwDesiredAccess);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateService(
            IntPtr hSCManager,
            string lpServiceName,
            string lpDisplayName,
            uint dwDesiredAccess,
            uint dwServiceType,
            uint dwStartType,
            uint dwErrorControl,
            string lpBinaryPathName,
            string lpLoadOrderGroup,
            IntPtr lpdwTagId,
            string lpDependencies,
            string lpServiceStartName,
            string lpPassword);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool ChangeServiceConfig(
            IntPtr hService,
            uint dwServiceType,
            uint dwStartType,
            uint dwErrorControl,
            string lpBinaryPathName,
            string lpLoadOrderGroup,
            IntPtr lpdwTagId,
            string lpDependencies,
            string lpServiceStartName,
            string lpPassword,
            string lpDisplayName);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool ChangeServiceConfig2(IntPtr hService, uint dwInfoLevel, IntPtr lpInfo);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DeleteService(IntPtr hService);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool CloseServiceHandle(IntPtr hSCObject);

        public static bool IsElevated()
        {
            try
            {
                using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
                {
                    WindowsPrincipal principal = new WindowsPrincipal(identity);
                    return principal.IsInRole(WindowsBuiltInRole.Administrator);
                }
            }
            catch
            {
                return false;
            }
        }

        public static string MapError(int error)
        {
            switch (error)
            {
                case 5: return "SERVICE_ACCESS_DENIED";
                case 1052: return "SERVICE_CONTROL_FAILED";
                case 1053: return "SERVICE_START_TIMEOUT";
                case 1058: return "SERVICE_DISABLED";
                case 1060: return "SERVICE_NOT_INSTALLED";
                case 1062: return "SERVICE_NOT_STARTED";
                case 1072: return "SERVICE_MARKED_FOR_DELETE";
                default: return "SERVICE_ERROR_" + error.ToString(CultureInfo.InvariantCulture);
            }
        }

        public static HostError LastError(string what)
        {
            int error = Marshal.GetLastWin32Error();
            string detail;
            try { detail = new Win32Exception(error).Message; } catch { detail = string.Empty; }
            return new HostError(
                MapError(error),
                what + "（Win32 " + error.ToString(CultureInfo.InvariantCulture) + (detail.Length > 0 ? "：" + detail : string.Empty) + "）");
        }

        public static IntPtr OpenScm()
        {
            IntPtr scm = OpenSCManager(null, null, SC_MANAGER_ALL_ACCESS);
            if (scm == IntPtr.Zero) throw LastError("打开服务控制管理器（SCM）失败");
            return scm;
        }

        public static IntPtr OpenSvc(IntPtr scm, string name)
        {
            IntPtr svc = OpenService(scm, name, SERVICE_ALL_ACCESS);
            if (svc == IntPtr.Zero) throw LastError("打开服务 " + name + " 失败");
            return svc;
        }

        public static void Close(IntPtr handle)
        {
            if (handle != IntPtr.Zero)
            {
                try { CloseServiceHandle(handle); } catch { }
            }
        }

        public static bool SetDescription(IntPtr svc, string text)
        {
            IntPtr str = Marshal.StringToHGlobalUni(text);
            IntPtr ptr = Marshal.AllocHGlobal(IntPtr.Size);
            try
            {
                Marshal.WriteIntPtr(ptr, str);
                return ChangeServiceConfig2(svc, SERVICE_CONFIG_DESCRIPTION, ptr);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
                Marshal.FreeHGlobal(str);
            }
        }

        public static bool SetRecoveryActions(IntPtr svc)
        {
            uint[] delays = new uint[] { 5000, 10000, 30000 };
            int actionSize = Marshal.SizeOf(typeof(SC_ACTION));
            int infoSize = Marshal.SizeOf(typeof(SERVICE_FAILURE_ACTIONS));
            IntPtr actions = Marshal.AllocHGlobal(actionSize * delays.Length);
            IntPtr info = Marshal.AllocHGlobal(infoSize);
            try
            {
                for (int i = 0; i < delays.Length; i++)
                {
                    SC_ACTION action = new SC_ACTION();
                    action.Type = 1; // SC_ACTION_RESTART
                    action.Delay = delays[i];
                    Marshal.StructureToPtr(action, new IntPtr(actions.ToInt64() + (long)i * actionSize), false);
                }
                SERVICE_FAILURE_ACTIONS data = new SERVICE_FAILURE_ACTIONS();
                data.dwResetPeriod = 86400;
                data.lpRebootMsg = IntPtr.Zero;
                data.lpCommand = IntPtr.Zero;
                data.cActions = (uint)delays.Length;
                data.lpsaActions = actions;
                Marshal.StructureToPtr(data, info, false);
                return ChangeServiceConfig2(svc, SERVICE_CONFIG_FAILURE_ACTIONS, info);
            }
            finally
            {
                Marshal.FreeHGlobal(info);
                Marshal.FreeHGlobal(actions);
            }
        }
    }

    internal static class HostStatus
    {
        public static string ProbeHost(string host)
        {
            string h = (host ?? string.Empty).Trim();
            if (h.Length == 0 || h == "0.0.0.0" || h == "*" || h == "::" || h == "[::]") return "127.0.0.1";
            if (h == "::1") return "[::1]";
            if (h.IndexOf(':') >= 0 && !h.StartsWith("[")) return "[" + h + "]";
            return h;
        }

        public static string DisplayUrl(HostConfig cfg)
        {
            string h = (cfg.Host ?? string.Empty).Trim();
            if (h.Length == 0) h = "127.0.0.1";
            if (h == "0.0.0.0" || h == "*") h = "127.0.0.1";
            if (h == "::") h = "[::]";
            else if (h.IndexOf(':') >= 0 && !h.StartsWith("[")) h = "[" + h + "]";
            return "http://" + h + ":" + cfg.Port.ToString(CultureInfo.InvariantCulture);
        }

        public static bool ProbeHttp(HostConfig cfg, out bool initialized, out string protocolVersion)
        {
            initialized = false;
            protocolVersion = null;
            try
            {
                string url = "http://" + ProbeHost(cfg.Host) + ":" + cfg.Port.ToString(CultureInfo.InvariantCulture) + "/auth/status";
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "GET";
                request.Proxy = null;
                request.Timeout = 800;
                request.ReadWriteTimeout = 800;
                request.KeepAlive = false;
                request.AllowAutoRedirect = false;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (Stream stream = response.GetResponseStream())
                using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                {
                    string text = reader.ReadToEnd();
                    Dictionary<string, object> doc = new JavaScriptSerializer().DeserializeObject(text) as Dictionary<string, object>;
                    if (doc == null) return false;
                    object initObj;
                    if (doc.TryGetValue("initialized", out initObj) && initObj is bool) initialized = (bool)initObj;
                    object verObj;
                    if (doc.TryGetValue("version", out verObj) && verObj != null) protocolVersion = Convert.ToString(verObj, CultureInfo.InvariantCulture);
                    return true;
                }
            }
            catch
            {
                initialized = false;
                protocolVersion = null;
                return false;
            }
        }

        private static string MapStartup(object startValue)
        {
            try
            {
                int value = Convert.ToInt32(startValue, CultureInfo.InvariantCulture);
                switch (value)
                {
                    case 2: return "auto";
                    case 3: return "manual";
                    case 4: return "disabled";
                    case 0: return "boot";
                    case 1: return "system";
                    default: return "unknown";
                }
            }
            catch
            {
                return "unknown";
            }
        }

        private static string MapScmState(ServiceControllerStatus status)
        {
            switch (status)
            {
                case ServiceControllerStatus.Running: return "running";
                case ServiceControllerStatus.Stopped: return "stopped";
                case ServiceControllerStatus.Paused: return "paused";
                case ServiceControllerStatus.StartPending: return "start-pending";
                case ServiceControllerStatus.StopPending: return "stop-pending";
                case ServiceControllerStatus.ContinuePending: return "continue-pending";
                case ServiceControllerStatus.PausePending: return "pause-pending";
                default: return "unknown";
            }
        }

        public static bool ReadMarker(out string version)
        {
            version = null;
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(HostInfo.MarkerKey, false))
                {
                    if (key == null) return false;
                    object v = key.GetValue("Version");
                    if (v != null) version = Convert.ToString(v, CultureInfo.InvariantCulture);
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        public static bool IsServiceRegistered(string serviceName)
        {
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + serviceName, false))
                {
                    return key != null;
                }
            }
            catch
            {
                return false;
            }
        }

        public static Dictionary<string, object> Build(HostConfig cfg)
        {
            string markerVersion;
            bool marker = ReadMarker(out markerVersion);
            bool registered = IsServiceRegistered(cfg.ServiceName);
            string startupType = "unknown";
            string scmState = "not-registered";
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + cfg.ServiceName, false))
                {
                    if (key != null)
                    {
                        object start = key.GetValue("Start");
                        if (start != null) startupType = MapStartup(start);
                    }
                }
            }
            catch { }
            if (registered)
            {
                try
                {
                    using (ServiceController controller = new ServiceController(cfg.ServiceName))
                    {
                        controller.Refresh();
                        scmState = MapScmState(controller.Status);
                    }
                }
                catch
                {
                    scmState = "unknown";
                }
            }

            bool installed = marker || registered;
            bool localInit = HostConfig.IsInitializedLocal(cfg.DataDir);
            bool httpInit;
            string protocolVersion;
            bool reachable = ProbeHttp(cfg, out httpInit, out protocolVersion);
            bool initialized = reachable ? httpInit : localInit;

            string state;
            string initializedSource;
            if (reachable)
            {
                initializedSource = httpInit ? "http" : "http-uninitialized";
            }
            else
            {
                initializedSource = localInit ? "data-dir" : "none";
            }
            if (!registered)
            {
                state = installed ? "unregistered" : "not-installed";
            }
            else if (!initialized)
            {
                state = "not-initialized";
            }
            else if (scmState == "running" && reachable)
            {
                state = "running";
            }
            else if (scmState == "running")
            {
                state = "unknown";
            }
            else
            {
                state = "stopped";
            }

            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = true;
            map["platform"] = "win32";
            map["serviceName"] = cfg.ServiceName;
            map["installed"] = installed;
            map["registered"] = registered;
            map["startupType"] = startupType;
            map["scmState"] = scmState;
            map["state"] = state;
            map["initialized"] = initialized;
            map["initializedSource"] = initializedSource;
            map["reachable"] = reachable;
            map["hostVersion"] = HostInfo.HostVersion;
            map["version"] = HostInfo.HostVersion;
            map["protocolVersion"] = protocolVersion;
            map["markerVersion"] = markerVersion;
            map["dataDir"] = cfg.DataDir;
            map["host"] = cfg.Host;
            map["port"] = cfg.Port;
            map["url"] = DisplayUrl(cfg);
            map["configPath"] = cfg.ConfigPath;
            map["configExists"] = cfg.Exists();
            map["installDir"] = cfg.HostDir;
            map["nodePath"] = cfg.NodePath;
            map["appPath"] = cfg.AppPath;
            bool allowRemoteAdmin;
            List<string> trustedProxies;
            ReadKnowledgeConfig(cfg.DataDir, out allowRemoteAdmin, out trustedProxies);
            map["allowRemoteAdmin"] = allowRemoteAdmin;
            map["trustedProxies"] = trustedProxies;
            map["error"] = null;
            return map;
        }

        /// <summary>
        /// 读取知识服务数据目录 config.json 里的跨机管理开关与可信代理（票 14）。
        /// 文件不存在 / 坏 JSON / 字段类型不对时按关闭与空列表处理，不抛错。
        /// </summary>
        private static void ReadKnowledgeConfig(string dataDir, out bool allowRemoteAdmin, out List<string> trustedProxies)
        {
            allowRemoteAdmin = false;
            trustedProxies = new List<string>();
            try
            {
                if (string.IsNullOrEmpty(dataDir)) return;
                string file = Path.Combine(dataDir, "config.json");
                if (!File.Exists(file)) return;
                Dictionary<string, object> doc = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(file, Encoding.UTF8)) as Dictionary<string, object>;
                if (doc == null) return;
                object remote;
                if (doc.TryGetValue("allowRemoteAdmin", out remote) && remote is bool) allowRemoteAdmin = (bool)remote;
                object proxies;
                if (doc.TryGetValue("trustedProxies", out proxies) && proxies != null && !(proxies is string))
                {
                    System.Collections.IEnumerable list = proxies as System.Collections.IEnumerable;
                    if (list != null)
                    {
                        foreach (object item in list)
                        {
                            string text = item as string;
                            if (!string.IsNullOrEmpty(text) && text.Trim().Length > 0) trustedProxies.Add(text);
                        }
                    }
                }
            }
            catch
            {
                allowRemoteAdmin = false;
                trustedProxies = new List<string>();
            }
        }

        public static Dictionary<string, object> BuildLive(HostConfig cfg, HostOrchestrator orchestrator)
        {
            bool localInit = HostConfig.IsInitializedLocal(cfg.DataDir);
            bool httpInit;
            string protocolVersion;
            bool reachable = ProbeHttp(cfg, out httpInit, out protocolVersion);
            bool initialized = reachable ? httpInit : localInit;
            bool alive = orchestrator != null && orchestrator.IsChildAlive;
            string state;
            if (alive && reachable && initialized) state = "running";
            else if (alive) state = "unknown";
            else if (!initialized) state = "not-initialized";
            else state = "stopped";
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = true;
            map["mode"] = "console";
            map["serviceName"] = cfg.ServiceName;
            map["state"] = state;
            map["initialized"] = initialized;
            map["reachable"] = reachable;
            map["version"] = HostInfo.HostVersion;
            map["hostVersion"] = HostInfo.HostVersion;
            map["protocolVersion"] = protocolVersion;
            map["dataDir"] = cfg.DataDir;
            map["host"] = cfg.Host;
            map["port"] = cfg.Port;
            map["url"] = orchestrator != null && !string.IsNullOrEmpty(orchestrator.Url) ? orchestrator.Url : DisplayUrl(cfg);
            map["childPid"] = orchestrator != null ? orchestrator.ChildPid : 0;
            map["configPath"] = cfg.ConfigPath;
            map["configExists"] = cfg.Exists();
            bool allowRemoteAdmin;
            List<string> trustedProxies;
            ReadKnowledgeConfig(cfg.DataDir, out allowRemoteAdmin, out trustedProxies);
            map["allowRemoteAdmin"] = allowRemoteAdmin;
            map["trustedProxies"] = trustedProxies;
            map["error"] = null;
            return map;
        }
    }

    internal static class ScmOps
    {
        private static void EnsureElevated()
        {
            if (!ScmNative.IsElevated())
            {
                throw new HostError("ELEVATION_REQUIRED", "需要管理员权限：请在提升后的管理员命令行或安装程序里运行。");
            }
        }

        private static void RequireConfigFile(HostConfig cfg)
        {
            if (!cfg.Exists())
            {
                throw new HostError("KB_SERVICE_CONFIG_MISSING", "找不到服务配置文件：" + cfg.ConfigPath + "（先运行 ensure-config）");
            }
        }

        private static void EnsureRegistered(HostConfig cfg)
        {
            if (!HostStatus.IsServiceRegistered(cfg.ServiceName))
            {
                throw new HostError("SERVICE_NOT_INSTALLED", "Windows 服务还没安装：" + cfg.ServiceName);
            }
        }

        private static string ServiceBinaryPath(HostConfig cfg)
        {
            string hostExe = Path.Combine(cfg.HostDir, "KbServiceHost.exe");
            if (!File.Exists(hostExe))
            {
                throw new HostError("KB_SERVICE_HOST_EXE_MISSING", "找不到服务宿主程序：" + hostExe);
            }
            StringBuilder sb = new StringBuilder();
            sb.Append('"').Append(hostExe).Append('"');
            sb.Append(" service --config ");
            sb.Append('"').Append(cfg.ConfigPath).Append('"');
            return sb.ToString();
        }

        private static void WriteMarker(HostConfig cfg)
        {
            try
            {
                using (RegistryKey key = Registry.LocalMachine.CreateSubKey(HostInfo.MarkerKey))
                {
                    if (key == null) throw new HostError("SERVICE_REGISTER_FAILED", "无法写入安装登记：" + HostInfo.MarkerKey);
                    key.SetValue("InstallDir", cfg.HostDir);
                    key.SetValue("Version", HostInfo.HostVersion);
                    key.SetValue("ConfigPath", cfg.ConfigPath);
                    key.SetValue("ServiceName", cfg.ServiceName);
                    key.SetValue("InstalledAt", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture));
                }
            }
            catch (HostError)
            {
                throw;
            }
            catch (Exception ex)
            {
                throw new HostError("SERVICE_REGISTER_FAILED", "写入安装登记失败：" + ex.Message);
            }
        }

        private static void RemoveMarker()
        {
            try
            {
                Registry.LocalMachine.DeleteSubKeyTree(HostInfo.MarkerKey, false);
            }
            catch
            {
                // 卸载登记清不掉不阻断服务删除；下次安装会覆盖。
            }
        }

        public static Dictionary<string, object> Register(HostConfig cfg, HostLogger logger)
        {
            EnsureElevated();
            RequireConfigFile(cfg);
            string binaryPath = ServiceBinaryPath(cfg);
            IntPtr scm = IntPtr.Zero;
            IntPtr svc = IntPtr.Zero;
            bool created = false;
            try
            {
                scm = ScmNative.OpenScm();
                try
                {
                    svc = ScmNative.OpenSvc(scm, cfg.ServiceName);
                }
                catch (HostError error)
                {
                    if (error.Code != "SERVICE_NOT_INSTALLED") throw;
                    svc = IntPtr.Zero;
                }
                if (svc == IntPtr.Zero)
                {
                    svc = CreateService(scm, cfg.ServiceName, binaryPath);
                    if (svc == IntPtr.Zero) throw ScmNative.LastError("创建 Windows 服务 " + cfg.ServiceName + " 失败");
                    created = true;
                }
                else
                {
                    if (!ScmNative.ChangeServiceConfig(
                        svc,
                        ScmNative.SERVICE_NO_CHANGE,
                        ScmNative.SERVICE_NO_CHANGE,
                        ScmNative.SERVICE_NO_CHANGE,
                        binaryPath,
                        null,
                        IntPtr.Zero,
                        null,
                        null,
                        null,
                        null))
                    {
                        throw ScmNative.LastError("更新 Windows 服务配置失败");
                    }
                }
                bool description = ScmNative.SetDescription(
                    svc,
                    "SeeAct 知识服务：本机远端知识源的 MCP 与管理面。按需启动；数据目录未初始化时不启动、不报告可用。");
                bool recovery = ScmNative.SetRecoveryActions(svc);
                WriteMarker(cfg);
                Dictionary<string, object> map = new Dictionary<string, object>();
                map["ok"] = true;
                map["action"] = "register";
                map["created"] = created;
                map["serviceName"] = cfg.ServiceName;
                map["registered"] = true;
                map["started"] = false;
                map["initialized"] = false;
                map["startupType"] = created ? "manual" : ReadStartupType(cfg.ServiceName);
                map["binaryPath"] = binaryPath;
                map["descriptionConfigured"] = description;
                map["recoveryConfigured"] = recovery;
                map["status"] = HostStatus.Build(cfg);
                logger.Log("info", "已注册 Windows 服务 " + cfg.ServiceName + "（created=" + created + "；start=manual 或保持原值；未启动、未初始化）");
                return map;
            }
            finally
            {
                ScmNative.Close(svc);
                ScmNative.Close(scm);
            }
        }

        private static IntPtr CreateService(IntPtr scm, string serviceName, string binaryPath)
        {
            return CreateServiceNative(
                scm,
                serviceName,
                HostInfo.ProductName,
                ScmNative.SERVICE_ALL_ACCESS,
                ScmNative.SERVICE_WIN32_OWN_PROCESS,
                ScmNative.SERVICE_DEMAND_START,
                ScmNative.SERVICE_ERROR_NORMAL,
                binaryPath,
                null,
                IntPtr.Zero,
                null,
                null,
                null);
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "CreateService")]
        private static extern IntPtr CreateServiceNative(
            IntPtr hSCManager,
            string lpServiceName,
            string lpDisplayName,
            uint dwDesiredAccess,
            uint dwServiceType,
            uint dwStartType,
            uint dwErrorControl,
            string lpBinaryPathName,
            string lpLoadOrderGroup,
            IntPtr lpdwTagId,
            string lpDependencies,
            string lpServiceStartName,
            string lpPassword);

        private static string ReadStartupType(string serviceName)
        {
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\" + serviceName, false))
                {
                    if (key == null) return "unknown";
                    object start = key.GetValue("Start");
                    int value = Convert.ToInt32(start, CultureInfo.InvariantCulture);
                    switch (value)
                    {
                        case 2: return "auto";
                        case 3: return "manual";
                        case 4: return "disabled";
                        default: return "unknown";
                    }
                }
            }
            catch
            {
                return "unknown";
            }
        }

        public static Dictionary<string, object> Unregister(HostConfig cfg, HostLogger logger)
        {
            EnsureElevated();
            if (!HostStatus.IsServiceRegistered(cfg.ServiceName))
            {
                RemoveMarker();
                Dictionary<string, object> already = new Dictionary<string, object>();
                already["ok"] = true;
                already["action"] = "unregister";
                already["already"] = true;
                already["deleted"] = false;
                already["serviceName"] = cfg.ServiceName;
                already["dataPreserved"] = true;
                already["status"] = HostStatus.Build(cfg);
                return already;
            }
            try
            {
                using (ServiceController controller = new ServiceController(cfg.ServiceName))
                {
                    controller.Refresh();
                    if (controller.Status != ServiceControllerStatus.Stopped)
                    {
                        try { controller.Stop(); } catch { }
                        WaitForStatus(controller, ServiceControllerStatus.Stopped, 20000);
                    }
                }
            }
            catch (Exception ex)
            {
                logger.Log("warn", "卸载前停止服务失败：" + ex.Message);
            }

            IntPtr scm = IntPtr.Zero;
            IntPtr svc = IntPtr.Zero;
            try
            {
                scm = ScmNative.OpenScm();
                try
                {
                    svc = ScmNative.OpenSvc(scm, cfg.ServiceName);
                }
                catch (HostError error)
                {
                    if (error.Code == "SERVICE_NOT_INSTALLED")
                    {
                        RemoveMarker();
                        Dictionary<string, object> already = new Dictionary<string, object>();
                        already["ok"] = true;
                        already["action"] = "unregister";
                        already["already"] = true;
                        already["deleted"] = false;
                        already["serviceName"] = cfg.ServiceName;
                        already["dataPreserved"] = true;
                        already["status"] = HostStatus.Build(cfg);
                        return already;
                    }
                    throw;
                }
                if (!ScmNative.DeleteService(svc))
                {
                    throw ScmNative.LastError("删除 Windows 服务失败");
                }
            }
            finally
            {
                ScmNative.Close(svc);
                ScmNative.Close(scm);
            }
            RemoveMarker();
            logger.Log("info", "已删除 Windows 服务 " + cfg.ServiceName + "（数据目录、配置与日志保留）");
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = true;
            map["action"] = "unregister";
            map["already"] = false;
            map["deleted"] = true;
            map["serviceName"] = cfg.ServiceName;
            map["dataPreserved"] = true;
            map["status"] = HostStatus.Build(cfg);
            return map;
        }

        private static bool WaitForStatus(ServiceController controller, ServiceControllerStatus wanted, int timeoutMs)
        {
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            for (;;)
            {
                try
                {
                    controller.Refresh();
                    if (controller.Status == wanted) return true;
                }
                catch { }
                if (DateTime.UtcNow >= deadline) break;
                Thread.Sleep(250);
            }
            try
            {
                controller.Refresh();
                return controller.Status == wanted;
            }
            catch
            {
                return false;
            }
        }

        private static Dictionary<string, object> AttachStatus(HostConfig cfg)
        {
            Dictionary<string, object> extra = new Dictionary<string, object>();
            try { extra["status"] = HostStatus.Build(cfg); } catch { }
            return extra;
        }

        private static HostError FromServiceException(string what, Exception ex, HostConfig cfg)
        {
            string error = "SERVICE_CONTROL_FAILED";
            string message = what + "：" + ex.Message;
            Win32Exception win32 = ex as Win32Exception;
            if (win32 != null)
            {
                error = ScmNative.MapError(win32.NativeErrorCode);
                message = what + "（Win32 " + win32.NativeErrorCode.ToString(CultureInfo.InvariantCulture) + "：" + win32.Message + "）";
            }
            return new HostError(error, message, AttachStatus(cfg));
        }

        public static Dictionary<string, object> Start(HostConfig cfg, HostLogger logger)
        {
            EnsureElevated();
            RequireConfigFile(cfg);
            EnsureRegistered(cfg);
            if (!HostConfig.IsInitializedLocal(cfg.DataDir))
            {
                throw new HostError(
                    "KB_NOT_INITIALIZED",
                    "知识服务数据目录还没初始化：本机管理员先运行 kb-mcp admin init（口令只经交互/标准输入），初始化后才允许启动服务。",
                    AttachStatus(cfg));
            }
            bool changed = false;
            try
            {
                using (ServiceController controller = new ServiceController(cfg.ServiceName))
                {
                    controller.Refresh();
                    if (controller.Status != ServiceControllerStatus.Running)
                    {
                        controller.Start();
                        changed = true;
                        if (!WaitForStatus(controller, ServiceControllerStatus.Running, 30000))
                        {
                            throw new HostError("SERVICE_START_TIMEOUT", "Windows 服务在 30 秒内没有进入 Running。", AttachStatus(cfg));
                        }
                    }
                }
            }
            catch (HostError)
            {
                throw;
            }
            catch (Exception ex)
            {
                throw FromServiceException("启动 Windows 服务失败", ex, cfg);
            }
            // SCM 报 Running 后再等服务接口真实可用（初始化完成且 /auth/status 可答）。
            DateTime deadline = DateTime.UtcNow.AddSeconds(15);
            bool ready = false;
            for (;;)
            {
                bool init;
                string version;
                if (HostStatus.ProbeHttp(cfg, out init, out version) && init)
                {
                    ready = true;
                    break;
                }
                if (DateTime.UtcNow >= deadline) break;
                Thread.Sleep(250);
            }
            if (!ready)
            {
                throw new HostError(
                    "SERVICE_NOT_REACHABLE",
                    "Windows 服务进程已启动，但知识服务接口在 15 秒内没有就绪（请查看日志并确认数据目录已初始化）。",
                    AttachStatus(cfg));
            }
            logger.Log("info", "已启动 Windows 服务 " + cfg.ServiceName);
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = true;
            map["action"] = "start";
            map["changed"] = changed;
            map["serviceName"] = cfg.ServiceName;
            map["status"] = HostStatus.Build(cfg);
            return map;
        }

        public static Dictionary<string, object> Stop(HostConfig cfg, HostLogger logger)
        {
            EnsureElevated();
            RequireConfigFile(cfg);
            EnsureRegistered(cfg);
            bool changed = false;
            try
            {
                using (ServiceController controller = new ServiceController(cfg.ServiceName))
                {
                    controller.Refresh();
                    if (controller.Status != ServiceControllerStatus.Stopped)
                    {
                        controller.Stop();
                        changed = true;
                        if (!WaitForStatus(controller, ServiceControllerStatus.Stopped, 25000))
                        {
                            throw new HostError("SERVICE_STOP_TIMEOUT", "Windows 服务在 25 秒内没有进入 Stopped。", AttachStatus(cfg));
                        }
                    }
                }
            }
            catch (HostError)
            {
                throw;
            }
            catch (Exception ex)
            {
                throw FromServiceException("停止 Windows 服务失败", ex, cfg);
            }
            logger.Log("info", "已停止 Windows 服务 " + cfg.ServiceName);
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = true;
            map["action"] = "stop";
            map["changed"] = changed;
            map["serviceName"] = cfg.ServiceName;
            map["status"] = HostStatus.Build(cfg);
            return map;
        }

        public static Dictionary<string, object> Restart(HostConfig cfg, HostLogger logger)
        {
            EnsureElevated();
            RequireConfigFile(cfg);
            EnsureRegistered(cfg);
            // 先停后起；SCM 不保证跨两个请求的原子性，结果按实际回读为准。
            Stop(cfg, logger);
            Dictionary<string, object> start = Start(cfg, logger);
            start["action"] = "restart";
            return start;
        }

        public static Dictionary<string, object> SetStartup(HostConfig cfg, HostLogger logger, string mode)
        {
            EnsureElevated();
            RequireConfigFile(cfg);
            EnsureRegistered(cfg);
            uint startType;
            string wanted;
            switch ((mode ?? string.Empty).ToLowerInvariant())
            {
                case "manual":
                    startType = ScmNative.SERVICE_DEMAND_START;
                    wanted = "manual";
                    break;
                case "auto":
                    startType = ScmNative.SERVICE_AUTO_START;
                    wanted = "auto";
                    break;
                case "disabled":
                    startType = ScmNative.SERVICE_DISABLED;
                    wanted = "disabled";
                    break;
                default:
                    throw new HostError("KB_BAD_ARGS", "启动类型只支持 manual / auto / disabled（收到 " + (mode ?? string.Empty) + "）");
            }
            IntPtr scm = IntPtr.Zero;
            IntPtr svc = IntPtr.Zero;
            try
            {
                scm = ScmNative.OpenScm();
                svc = ScmNative.OpenSvc(scm, cfg.ServiceName);
                if (!ScmNative.ChangeServiceConfig(
                    svc,
                    ScmNative.SERVICE_NO_CHANGE,
                    startType,
                    ScmNative.SERVICE_NO_CHANGE,
                    null,
                    null,
                    IntPtr.Zero,
                    null,
                    null,
                    null,
                    null))
                {
                    throw ScmNative.LastError("修改 Windows 服务启动类型失败");
                }
            }
            finally
            {
                ScmNative.Close(svc);
                ScmNative.Close(scm);
            }
            string actual = ReadStartupType(cfg.ServiceName);
            logger.Log("info", "Windows 服务 " + cfg.ServiceName + " 启动类型：" + actual);
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = actual == wanted;
            map["action"] = "startup";
            map["serviceName"] = cfg.ServiceName;
            map["startupType"] = actual;
            map["requested"] = wanted;
            if (actual != wanted)
            {
                map["code"] = "SERVICE_STARTUP_TYPE_NOT_APPLIED";
                map["message"] = "启动类型修改后回读不一致（请求 " + wanted + "，读到 " + actual + "）";
            }
            map["status"] = HostStatus.Build(cfg);
            return map;
        }
    }

    // Windows 服务本体：真实 ServiceBase；OnStart 只在数据目录已初始化时启动 Node 子进程。
    internal sealed class KbWindowsService : ServiceBase
    {
        private readonly HostConfig _cfg;
        private readonly HostLogger _logger;
        private HostOrchestrator _orchestrator;

        public KbWindowsService(HostConfig cfg)
        {
            _cfg = cfg;
            _logger = new HostLogger(cfg.LogDir);
            ServiceName = cfg.ServiceName;
            CanStop = true;
            CanPauseAndContinue = false;
            CanShutdown = true;
            AutoLog = false;
        }

        protected override void OnStart(string[] args)
        {
            RequestAdditionalTime(40000);
            _orchestrator = new HostOrchestrator(_cfg, _logger);
            _orchestrator.UnexpectedExit = OnUnexpectedExit;
            try
            {
                _logger.Log("info", "Windows 服务 " + _cfg.ServiceName + " 收到启动请求");
                _orchestrator.Start();
            }
            catch (Exception ex)
            {
                _logger.Log("error", "服务启动失败：" + ex.Message);
                try { Environment.Exit(1); } catch { }
            }
        }

        private void OnUnexpectedExit(string message)
        {
            // 子进程意外退出：让宿主进程以非零退出码结束，由 SCM 的恢复动作（重启）接管；
            // 不能在子进程已死时还让 SCM 认为服务在 Running。
            try { Environment.Exit(1); } catch { }
        }

        protected override void OnStop()
        {
            RequestAdditionalTime(30000);
            try
            {
                if (_orchestrator != null) _orchestrator.Stop();
                _logger.Log("info", "Windows 服务 " + _cfg.ServiceName + " 已停止");
            }
            catch (Exception ex)
            {
                _logger.Log("error", "服务停止时出错：" + ex.Message);
            }
        }

        protected override void OnShutdown()
        {
            try
            {
                if (_orchestrator != null) _orchestrator.Stop();
                _logger.Log("info", "系统关机：已停止知识服务子进程");
            }
            catch (Exception ex)
            {
                _logger.Log("error", "系统关机停止服务时出错：" + ex.Message);
            }
            base.OnShutdown();
        }
    }

    internal sealed class CliOptions
    {
        private readonly Dictionary<string, string> _flags = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public bool Json
        {
            get { return Has("json"); }
        }

        public static CliOptions Parse(string[] args, int start)
        {
            CliOptions options = new CliOptions();
            string[] booleans = new string[] { "json", "help", "h", "force" };
            for (int i = start; i < args.Length; i++)
            {
                string arg = args[i] ?? string.Empty;
                if (!arg.StartsWith("--")) continue;
                string name = arg.Substring(2);
                string value = null;
                int eq = name.IndexOf('=');
                if (eq > 0)
                {
                    value = name.Substring(eq + 1);
                    name = name.Substring(0, eq);
                }
                else
                {
                    bool isBoolean = false;
                    for (int b = 0; b < booleans.Length; b++)
                    {
                        if (string.Equals(booleans[b], name, StringComparison.OrdinalIgnoreCase)) { isBoolean = true; break; }
                    }
                    if (isBoolean)
                    {
                        value = "true";
                    }
                    else if (i + 1 < args.Length && !(args[i + 1] ?? string.Empty).StartsWith("--"))
                    {
                        value = args[i + 1];
                        i++;
                    }
                    else
                    {
                        value = "true";
                    }
                }
                options._flags[name] = value;
            }
            return options;
        }

        public bool Has(string name)
        {
            return _flags.ContainsKey(name);
        }

        public string Get(string name)
        {
            string value;
            return _flags.TryGetValue(name, out value) ? value : null;
        }

        public string Requirement(string name)
        {
            string value = Get(name);
            if (string.IsNullOrEmpty(value) || value == "true")
            {
                throw new HostError("KB_BAD_ARGS", "缺 --" + name + " <值>");
            }
            return value;
        }
    }

    internal static class Program
    {
        private static readonly string Usage =
            "SeeAct 知识服务宿主 " + HostInfo.HostVersion + "\r\n" +
            "用法：\r\n" +
            "  KbServiceHost.exe service [--config <service.json>]             被 SCM 启动的服务入口\r\n" +
            "  KbServiceHost.exe run-console [--config <service.json>]          同一编排的控制台模式（台架用）\r\n" +
            "  KbServiceHost.exe ensure-config [--config <service.json>]        只在缺失时写默认机器配置，不建数据目录\r\n" +
            "  KbServiceHost.exe configure --data <目录> [--host <地址>] [--port <端口>] [--node <node.exe>] [--app <kb-mcp.mjs>] [--config <service.json>]\r\n" +
            "  KbServiceHost.exe register [--config <service.json>]             注册 Windows 服务（Start=Manual，不启动、不初始化）\r\n" +
            "  KbServiceHost.exe unregister [--config <service.json>]           停止并删除服务（保留数据目录/配置/日志）\r\n" +
            "  KbServiceHost.exe status [--json] [--config <service.json>]      服务/安装/初始化/监听状态\r\n" +
            "  KbServiceHost.exe start | stop | restart [--config <service.json>]\r\n" +
            "  KbServiceHost.exe startup manual|auto|disabled [--config <service.json>]\r\n" +
            "  KbServiceHost.exe version\r\n" +
            "\r\n" +
            "所有命令都支持 --json（stdout 单行 JSON；失败写 stderr 并退出 1）。\r\n" +
            "本程序不初始化数据目录、不创建管理员/口令/会话；初始化只能用 kb-mcp admin init（交互/stdin 口令）。\r\n";

        private static int Main(string[] args)
        {
            try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
            bool json = false;
            try
            {
                if (args == null || args.Length == 0) args = new string[] { "status" };
                string command = (args[0] ?? string.Empty).ToLowerInvariant();
                CliOptions options = CliOptions.Parse(args, 1);
                json = options.Json;
                if (command == "help" || command == "--help" || command == "-h" || command == "/?")
                {
                    Console.Out.Write(Usage);
                    return 0;
                }
                if (command == "version")
                {
                    Dictionary<string, object> version = new Dictionary<string, object>();
                    version["ok"] = true;
                    version["product"] = HostInfo.ProductName;
                    version["version"] = HostInfo.HostVersion;
                    version["hostVersion"] = HostInfo.HostVersion;
                    if (!json)
                    {
                        Console.Out.WriteLine("SeeAct 知识服务宿主 " + HostInfo.HostVersion);
                    }
                    else
                    {
                        Console.Out.WriteLine(Json.Encode(version));
                    }
                    return 0;
                }

                string configPath = options.Get("config");
                HostConfig cfg = HostConfig.Load(configPath);
                HostLogger logger = new HostLogger(cfg.LogDir);

                if (command == "service")
                {
                    ServiceBase.Run(new KbWindowsService(cfg));
                    return 0;
                }
                if (command == "configure")
                {
                    return CommandConfigure(cfg, options);
                }
                if (command == "ensure-config")
                {
                    return CommandEnsureConfig(cfg, options);
                }
                if (command == "register")
                {
                    return PrintMap(ScmOps.Register(cfg, logger), options.Json, true);
                }
                if (command == "unregister")
                {
                    return PrintMap(ScmOps.Unregister(cfg, logger), options.Json, true);
                }
                if (command == "status")
                {
                    return PrintMap(HostStatus.Build(cfg), options.Json, false);
                }
                if (command == "start")
                {
                    return PrintMap(ScmOps.Start(cfg, logger), options.Json, false);
                }
                if (command == "stop")
                {
                    return PrintMap(ScmOps.Stop(cfg, logger), options.Json, false);
                }
                if (command == "restart")
                {
                    return PrintMap(ScmOps.Restart(cfg, logger), options.Json, false);
                }
                if (command == "startup")
                {
                    string mode = args.Length > 1 ? args[1] : string.Empty;
                    return PrintMap(ScmOps.SetStartup(cfg, logger, mode), options.Json, false);
                }
                if (command == "run-console")
                {
                    return RunConsole(cfg, logger, options.Json);
                }
                throw new HostError("KB_BAD_ARGS", "不认识的服务宿主命令：" + command + "\r\n\r\n" + Usage);
            }
            catch (HostError error)
            {
                return ReportError(error, json);
            }
            catch (Exception ex)
            {
                return ReportError(new HostError("HOST_INTERNAL_ERROR", ex.Message), json);
            }
        }

        private static int CommandConfigure(HostConfig cfg, CliOptions options)
        {
            if (options.Has("data")) cfg.RawDataDir = Path.GetFullPath(options.Requirement("data"));
            if (options.Has("node")) cfg.RawNodePath = Path.GetFullPath(options.Requirement("node"));
            if (options.Has("app")) cfg.RawAppPath = Path.GetFullPath(options.Requirement("app"));
            if (options.Has("host"))
            {
                string host = options.Requirement("host");
                cfg.Host = host;
            }
            if (options.Has("port"))
            {
                int port;
                if (!int.TryParse(options.Requirement("port"), NumberStyles.Integer, CultureInfo.InvariantCulture, out port) || port < 1 || port > 65535)
                {
                    throw new HostError("KB_BAD_ARGS", "--port 必须是 1–65535 的整数");
                }
                cfg.Port = port;
            }
            if (options.Has("service-name")) cfg.ServiceName = options.Requirement("service-name");
            if (options.Has("ready-timeout-ms"))
            {
                int value;
                if (!int.TryParse(options.Requirement("ready-timeout-ms"), NumberStyles.Integer, CultureInfo.InvariantCulture, out value) || value < 100)
                {
                    throw new HostError("KB_BAD_ARGS", "--ready-timeout-ms 必须是不小于 100 的整数");
                }
                cfg.ReadyTimeoutMs = value;
            }
            if (options.Has("stop-timeout-ms"))
            {
                int value;
                if (!int.TryParse(options.Requirement("stop-timeout-ms"), NumberStyles.Integer, CultureInfo.InvariantCulture, out value) || value < 100)
                {
                    throw new HostError("KB_BAD_ARGS", "--stop-timeout-ms 必须是不小于 100 的整数");
                }
                cfg.StopTimeoutMs = value;
            }
            cfg.ResolvePaths();
            cfg.Save();
            Dictionary<string, object> map = cfg.Describe();
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["ok"] = true;
            result["action"] = "configure";
            result["configPath"] = cfg.ConfigPath;
            result["dataDir"] = cfg.DataDir;
            result["dataDirCreated"] = Directory.Exists(cfg.DataDir);
            result["host"] = cfg.Host;
            result["port"] = cfg.Port;
            result["nodePath"] = cfg.NodePath;
            result["appPath"] = cfg.AppPath;
            result["serviceName"] = cfg.ServiceName;
            result["readyTimeoutMs"] = cfg.ReadyTimeoutMs;
            result["stopTimeoutMs"] = cfg.StopTimeoutMs;
            result["config"] = map;
            return PrintMap(result, options.Json, true);
        }

        private static int CommandEnsureConfig(HostConfig cfg, CliOptions options)
        {
            bool existed = cfg.Exists();
            if (!existed) cfg.Save();
            Dictionary<string, object> map = cfg.Describe();
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["ok"] = true;
            result["action"] = "ensure-config";
            result["created"] = !existed;
            result["dataDirCreated"] = Directory.Exists(cfg.DataDir);
            result["configPath"] = cfg.ConfigPath;
            result["dataDir"] = cfg.DataDir;
            result["host"] = cfg.Host;
            result["port"] = cfg.Port;
            result["nodePath"] = cfg.NodePath;
            result["appPath"] = cfg.AppPath;
            result["serviceName"] = cfg.ServiceName;
            result["config"] = map;
            return PrintMap(result, options.Json, true);
        }

        private static int RunConsole(HostConfig cfg, HostLogger logger, bool json)
        {
            if (!cfg.Exists())
            {
                throw new HostError("KB_SERVICE_CONFIG_MISSING", "找不到服务配置文件：" + cfg.ConfigPath + "（先运行 configure）");
            }
            HostOrchestrator orchestrator = new HostOrchestrator(cfg, logger);
            string url = orchestrator.Start();
            Console.Out.WriteLine("host ready on " + url);
            Console.Out.Flush();

            ConcurrentQueue<string> queue = new ConcurrentQueue<string>();
            AutoResetEvent commandEvent = new AutoResetEvent(false);
            Thread reader = new Thread(delegate()
            {
                try
                {
                    string input;
                    while ((input = Console.In.ReadLine()) != null)
                    {
                        queue.Enqueue(input);
                        commandEvent.Set();
                    }
                }
                catch { }
                queue.Enqueue("__eof__");
                commandEvent.Set();
            });
            reader.IsBackground = true;
            reader.Start();

            for (;;)
            {
                string line;
                while (queue.TryDequeue(out line))
                {
                    string cmd = (line ?? string.Empty).Trim().ToLowerInvariant();
                    if (cmd == "shutdown" || cmd == "stop")
                    {
                        orchestrator.Stop();
                        Console.Out.WriteLine("host stopped");
                        Console.Out.Flush();
                        return 0;
                    }
                    if (cmd == "status")
                    {
                        Console.Out.WriteLine("host-status " + Json.Encode(HostStatus.BuildLive(cfg, orchestrator)));
                        Console.Out.Flush();
                    }
                }
                if (orchestrator.Started && !orchestrator.IsChildAlive)
                {
                    Console.Error.WriteLine("host error KB_SERVICE_CHILD_EXITED：知识服务子进程意外退出");
                    Console.Error.Flush();
                    return 3;
                }
                WaitHandle.WaitAny(new WaitHandle[] { commandEvent }, 200);
            }
        }

        private static int PrintMap(Dictionary<string, object> map, bool json, bool humanOnlyWhenJson)
        {
            bool ok = true;
            object okValue;
            if (map.TryGetValue("ok", out okValue) && okValue is bool) ok = (bool)okValue;
            if (json)
            {
                Console.Out.WriteLine(Json.Encode(map));
            }
            else
            {
                StringBuilder sb = new StringBuilder();
                foreach (KeyValuePair<string, object> pair in map)
                {
                    if (pair.Key == "ok" || pair.Key == "status" || pair.Key == "config") continue;
                    sb.Append(pair.Key).Append(": ").Append(Convert.ToString(pair.Value, CultureInfo.InvariantCulture)).Append("\r\n");
                }
                Console.Out.Write(sb.ToString());
            }
            Console.Out.Flush();
            return ok ? 0 : 1;
        }

        private static int ReportError(HostError error, bool json)
        {
            Dictionary<string, object> map = new Dictionary<string, object>();
            map["ok"] = false;
            map["code"] = error.Code;
            map["message"] = error.Message;
            if (error.Extra != null)
            {
                foreach (KeyValuePair<string, object> pair in error.Extra)
                {
                    map[pair.Key] = pair.Value;
                }
            }
            if (json)
            {
                Console.Error.WriteLine(Json.Encode(map));
            }
            else
            {
                Console.Error.WriteLine((error.Code ?? "ERROR") + "：" + error.Message);
                if (error.Extra != null && error.Extra.ContainsKey("status"))
                {
                    Console.Error.WriteLine("status: " + Json.Encode(error.Extra["status"]));
                }
            }
            Console.Error.Flush();
            return 1;
        }
    }
}
