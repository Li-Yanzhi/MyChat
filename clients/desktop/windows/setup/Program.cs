using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Windows.Forms;
using Microsoft.Win32;
using static NativeStrings;

static class Setup {
    const string Key = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\MyChatDesktop";
    static string Dir=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs","MyChat");
    static string Exe=Path.Combine(Dir,"MyChat.exe");
    static string Link=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"MyChat.lnk");
    static string Tool=Path.Combine(Dir,"MyChat-Setup.exe");
    static bool Confirm(string text) => MessageBox.Show(text,"MyChat 1.7.0", MessageBoxButtons.YesNo,MessageBoxIcon.Question)==DialogResult.Yes;
    static void Update(int pid){
        // Capture the running install location before waiting for its files to unlock.
        string target;
        using(var parent=Process.GetProcessById(pid)){
            target=parent.MainModule.FileName;
            if(!Path.GetFileName(target).Equals("MyChat.exe",StringComparison.OrdinalIgnoreCase))throw new InvalidDataException();
            using(var signal=System.Threading.EventWaitHandle.OpenExisting("MyChatUpdate-"+Path.GetFileNameWithoutExtension(Application.ExecutablePath)))signal.Set();
            if(!parent.WaitForExit(30000))throw new IOException(Get("setup.close"));
        }
        string root=Path.GetDirectoryName(target);
        string stage=Path.Combine(root,".update-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stage);
        var replaced=new System.Collections.Generic.Stack<string>();
        bool cleanup=false;
        try{
            using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("MyChat.zip"))
            using(var zip=new ZipArchive(stream,ZipArchiveMode.Read)){
                foreach(var part in zip.Entries){
                    if(part.Name!=part.FullName||part.Name.Length==0)throw new InvalidDataException();
                    using(var source=part.Open())using(var dest=File.Create(Path.Combine(stage,part.Name)))source.CopyTo(dest);
                }
            }
            if(String.Equals(root,Dir,StringComparison.OrdinalIgnoreCase))
                File.Copy(Application.ExecutablePath,Path.Combine(stage,"MyChat-Setup.exe"));
            foreach(var src in Directory.GetFiles(stage)){
                var dst=Path.Combine(root,Path.GetFileName(src));
                if(File.Exists(dst))File.Replace(src,dst,src+".bak");
                else File.Move(src,dst);
                replaced.Push(dst);
            }
            Process.Start(target);
            cleanup=true;
        }catch{
            foreach(string dst in replaced){
                var backup=Path.Combine(stage,Path.GetFileName(dst)+".bak");
                if(File.Exists(backup))File.Replace(backup,dst,null);
                else File.Delete(dst);
            }
            cleanup=true;
            Process.Start(target);
            throw;
        }finally{
            if(cleanup)try{Directory.Delete(stage,true);}catch(IOException){}
        }
        if(String.Equals(root,Dir,StringComparison.OrdinalIgnoreCase)){
            using(var key=Registry.CurrentUser.OpenSubKey(Key,true))
                key?.SetValue("DisplayVersion",Assembly.GetExecutingAssembly().GetName().Version.ToString(3));
        }
    }
    [STAThread] static void Main(string[] args){
        Application.EnableVisualStyles();
        bool remove=args.Length==1&&args[0]=="/uninstall";
        try{
            if(args.Length==2 && args[0]=="/update" && int.TryParse(args[1],out var pid)){Update(pid);return;}
            if (!Confirm(remove?Get("setup.uninstall"):Get("setup.install")+"\n\n"+Dir))return;
            if(File.Exists(Exe)){using(File.Open(Exe,FileMode.Open,FileAccess.ReadWrite,FileShare.None)){}}
            if(!remove)Directory.CreateDirectory(Dir);
            using(var stream=Assembly.GetExecutingAssembly().GetManifestResourceStream("MyChat.zip"))
            using(var zip=new ZipArchive(stream,ZipArchiveMode.Read)){
                foreach(var part in zip.Entries){
                    if(part.Name!=part.FullName||part.Name.Length==0)throw new InvalidDataException();
                    var path=Path.Combine(Dir,part.Name);
                    if(remove){if(File.Exists(path))File.Delete(path);continue;}
                    using(var source=part.Open())using(var dest=File.Create(path))source.CopyTo(dest);
                }
            }
            if(remove){
                if(File.Exists(Link))File.Delete(Link);
                Registry.CurrentUser.DeleteSubKeyTree(Key,false);
                MessageBox.Show(Get("setup.uninstalled"),"MyChat");
                return;
            }
            if(!String.Equals(Application.ExecutablePath,Tool,StringComparison.OrdinalIgnoreCase)) File.Copy(Application.ExecutablePath,Tool,true);
            using(var key=Registry.CurrentUser.CreateSubKey(Key)){
                key.SetValue("DisplayName","MyChat");
                key.SetValue("DisplayVersion","1.7.0");
                key.SetValue("DisplayIcon",Exe);
                key.SetValue("UninstallString","\""+Tool+"\" /uninstall");
            }
            dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link=shell.CreateShortcut(Link);
            link.TargetPath=Exe;link.WorkingDirectory=Dir;link.IconLocation=Exe+",0";link.Save();
            if(Confirm(Get("setup.launch")))Process.Start(Exe);
        }catch(Exception ex){MessageBox.Show(Get("setup.retry")+"\n"+ex.Message,"MyChat",MessageBoxButtons.OK,MessageBoxIcon.Error);}
    }
}
