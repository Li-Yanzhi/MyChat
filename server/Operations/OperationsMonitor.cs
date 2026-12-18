using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace MyChat;

/// <summary>Process measurements and capacity of the filesystem holding the data directory.</summary>
internal sealed record AdminRuntimeResponse(DateTimeOffset SampledAt, double UptimeSeconds, string OperatingSystem,
    string Framework, int LogicalProcessors, double CpuPercent, long WorkingSetBytes, long ManagedMemoryBytes,
    long? DiskTotalBytes, long? DiskAvailableBytes);

/// <summary>Request counters since this instance started, with average latency for short requests.</summary>
internal sealed record AdminTrafficResponse(long CompletedRequests, long ServerErrors, long InFlightRequests,
    long TimedRequests, double? AverageRequestMs);

internal sealed class OperationsMonitor(ILogger logger)
{
    internal static readonly TimeSpan SampleInterval = TimeSpan.FromSeconds(15);
    private readonly object sampleGate = new();
    private readonly long started = Stopwatch.GetTimestamp();
    private long cpuTimestamp = Stopwatch.GetTimestamp();
    private TimeSpan previousCpu = ProcessCpu();
    private AdminRuntimeResponse? sample;
    private long completed, errors, inFlight, timed, elapsedTicks;

    internal void Observe(HttpContext context)
    {
        long received = Stopwatch.GetTimestamp();
        bool measureLatency = context.Request.Path.Value is not ("/api/state" or "/api/relay" or "/api/meeting");
        Interlocked.Increment(ref inFlight);
        context.Response.OnCompleted(() =>
        {
            if (measureLatency && !context.RequestAborted.IsCancellationRequested)
            {
                Interlocked.Add(ref elapsedTicks, Stopwatch.GetElapsedTime(received).Ticks);
                Interlocked.Increment(ref timed);
            }
            if (context.Response.StatusCode >= 500) Interlocked.Increment(ref errors);
            Interlocked.Increment(ref completed);
            Interlocked.Decrement(ref inFlight);
            return Task.CompletedTask;
        });
    }

    internal AdminTrafficResponse Traffic()
    {
        long count = Interlocked.Read(ref timed);
        return new(Interlocked.Read(ref completed), Interlocked.Read(ref errors), Interlocked.Read(ref inFlight),
            count, count == 0 ? null : (double)Interlocked.Read(ref elapsedTicks) / count / TimeSpan.TicksPerMillisecond);
    }

    internal AdminRuntimeResponse Runtime(string dataDirectory)
    {
        lock (sampleGate)
        {
            long now = Stopwatch.GetTimestamp();
            var elapsed = Stopwatch.GetElapsedTime(cpuTimestamp, now);
            if (sample is not null && elapsed < SampleInterval) return sample;

            var (diskTotal, diskAvailable) = ReadDiskCapacity(dataDirectory);
            using var process = Process.GetCurrentProcess();
            var cpu = process.TotalProcessorTime;
            int processors = Environment.ProcessorCount;
            double percent = Math.Clamp(100 * (cpu - previousCpu).TotalSeconds / elapsed.TotalSeconds / processors, 0, 100);
            sample = new(DateTimeOffset.UtcNow, Stopwatch.GetElapsedTime(started, now).TotalSeconds,
                RuntimeInformation.OSDescription, RuntimeInformation.FrameworkDescription, processors,
                percent, process.WorkingSet64, GC.GetTotalMemory(false), diskTotal, diskAvailable);
            previousCpu = cpu;
            cpuTimestamp = now;
            return sample;
        }
    }

    private static TimeSpan ProcessCpu()
    {
        using var process = Process.GetCurrentProcess();
        return process.TotalProcessorTime;
    }

    private (long? Total, long? Available) ReadDiskCapacity(string directory)
    {
        try
        {
            if (!OperatingSystem.IsWindows())
            {
                var volume = new DriveInfo(directory);
                return (volume.TotalSize, volume.AvailableFreeSpace);
            }

            // DriveInfo on Windows reduces the directory to a drive letter, ignoring junctions and mounted volumes.
            string path = Path.EndsInDirectorySeparator(directory) ? directory : directory + Path.DirectorySeparatorChar;
            if (!GetDiskFreeSpaceExW(path, out ulong available, out ulong total, out _))
                throw new IOException("无法读取数据卷容量", new Win32Exception(Marshal.GetLastPInvokeError()));
            return (checked((long)total), checked((long)available));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            logger.LogWarning(error, "无法读取数据卷容量");
            return (null, null);
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetDiskFreeSpaceExW(string directory, out ulong available, out ulong total, out ulong totalFree);
}
