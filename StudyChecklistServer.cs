using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

internal static class StudyChecklistServer
{
    private const int PhonePort = 8765;
    private const int RequestTimeout = 2500;
    private static readonly Regex PageRequest = new Regex(
        @"^(GET|HEAD) /(?:study-checklist\.html)?(?:\?[^ \r\n]*)? HTTP/1\.[01]$",
        RegexOptions.CultureInvariant);

    private static int Main(string[] args)
    {
        Console.OutputEncoding = Encoding.UTF8;
        try
        {
            var page = File.ReadAllBytes(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "study-checklist.html"));
            IPAddress address;
            if (args.Length == 0)
            {
                address = ChooseAddress();
            }
            else if (!IPAddress.TryParse(args[0], out address) ||
                (!address.Equals(IPAddress.Loopback) && !IsPrivateAddress(address)))
            {
                throw new ArgumentException("请输入 127.0.0.1 或本机的私有 IPv4 地址。");
            }

            int port = address.Equals(IPAddress.Loopback) ? 0 : PhonePort;
            if (args.Length > 2 || (args.Length == 2 &&
                (!int.TryParse(args[1], out port) || port < 0 || port > 65535)))
            {
                throw new ArgumentException("用法：StudyChecklistServer.exe [IPv4 地址] [端口]");
            }

            var listener = new TcpListener(address, port);
            listener.ExclusiveAddressUse = true;
            listener.Start(8);
            try
            {
                Console.WriteLine("http://{0}:{1}/", address, ((IPEndPoint)listener.LocalEndpoint).Port);
                Console.WriteLine("在浏览器打开上面的网址。安卓访问时请连同一个可信 Wi-Fi。关闭窗口或按 Ctrl+C 停止。");
                while (true)
                {
                    using (var client = listener.AcceptTcpClient())
                    {
                        try
                        {
                            Respond(client, page);
                        }
                        catch (IOException error)
                        {
                            Console.Error.WriteLine("连接未完成：{0}", error.Message);
                        }
                        catch (SocketException error)
                        {
                            Console.Error.WriteLine("连接未完成：{0}", error.Message);
                        }
                    }
                }
            }
            finally
            {
                listener.Stop();
            }
        }
        catch (ArgumentException error) { return ReportStartupError(error, args.Length == 0); }
        catch (InvalidOperationException error) { return ReportStartupError(error, args.Length == 0); }
        catch (IOException error) { return ReportStartupError(error, args.Length == 0); }
        catch (SocketException error) { return ReportStartupError(error, args.Length == 0); }
        catch (UnauthorizedAccessException error) { return ReportStartupError(error, args.Length == 0); }
        catch (NetworkInformationException error) { return ReportStartupError(error, args.Length == 0); }
    }

    private static int ReportStartupError(Exception error, bool interactive)
    {
        Console.Error.WriteLine("无法启动星星打卡：{0}", error.Message);
        if (interactive && !Console.IsInputRedirected)
        {
            Console.WriteLine("按回车关闭。");
            Console.ReadLine();
        }
        return 1;
    }

    private static IPAddress ChooseAddress()
    {
        var options = new List<IPAddress> { IPAddress.Loopback };
        Console.WriteLine("星星打卡 · 请选择打开方式");
        Console.WriteLine("0. 仅本机（直接回车）");
        foreach (var adapter in NetworkInterface.GetAllNetworkInterfaces()
            .Where(adapter => adapter.OperationalStatus == OperationalStatus.Up))
        {
            foreach (var entry in adapter.GetIPProperties().UnicastAddresses)
            {
                if (!IsPrivateAddress(entry.Address) || options.Contains(entry.Address)) continue;
                Console.WriteLine("{0}. Android 同一 Wi-Fi：{1} ({2})", options.Count, adapter.Name, entry.Address);
                options.Add(entry.Address);
            }
        }
        Console.Write("输入序号：");
        string choice = Console.ReadLine();
        if (string.IsNullOrWhiteSpace(choice)) return IPAddress.Loopback;
        int index;
        if (!int.TryParse(choice, out index) || index < 0 || index >= options.Count)
        {
            throw new ArgumentException("请选择列表中的序号。");
        }
        return options[index];
    }

    private static bool IsPrivateAddress(IPAddress address)
    {
        if (address.AddressFamily != AddressFamily.InterNetwork) return false;
        var bytes = address.GetAddressBytes();
        return bytes[0] == 10 || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) ||
            (bytes[0] == 192 && bytes[1] == 168);
    }

    private static void Respond(TcpClient client, byte[] page)
    {
        client.SendTimeout = RequestTimeout;
        using (var stream = client.GetStream())
        {
            var buffer = new byte[8192];
            var watch = Stopwatch.StartNew();
            const string headerEnd = "\r\n\r\n";
            int length = 0;
            string request = "";
            while (length < buffer.Length && !request.Contains(headerEnd) &&
                watch.ElapsedMilliseconds < RequestTimeout)
            {
                stream.ReadTimeout = Math.Max(1, RequestTimeout - (int)watch.ElapsedMilliseconds);
                int read = stream.Read(buffer, length, buffer.Length - length);
                if (read == 0) break;
                length += read;
                request = Encoding.ASCII.GetString(buffer, 0, length);
            }
            if (length == 0) return;

            string line = request.Split(new[] { "\r\n" }, 2, StringSplitOptions.None)[0];
            bool complete = request.Contains(headerEnd);
            bool found = complete && PageRequest.IsMatch(line);
            string status = found ? "200 OK" : complete ? "404 Not Found" : "400 Bad Request";
            string mediaType = found ? "text/html" : "text/plain";
            var body = found ? page : Encoding.UTF8.GetBytes(complete ? "Not found." : "Invalid HTTP request.");
            var headers = Encoding.ASCII.GetBytes(string.Format(
                "HTTP/1.1 {0}\r\nContent-Type: {1}; charset=utf-8\r\nContent-Length: {2}\r\n" +
                "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
                status, mediaType, body.Length));
            stream.Write(headers, 0, headers.Length);
            if (!line.StartsWith("HEAD ", StringComparison.Ordinal))
            {
                stream.Write(body, 0, body.Length);
            }
        }
    }
}
