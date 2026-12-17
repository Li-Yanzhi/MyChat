using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Windows.Forms;
using Microsoft.Win32;

static class Setup {
    const string Key = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\MyChatDesktop";
    static string Dir=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs","MyChat");
    static string Exe=Path.Combine(Dir,"MyChat.exe");
    static string Link=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"MyChat.lnk");
    static string Tool=Path.Combine(Dir,"MyChat-Setup.exe");
    static bool Confirm(string text) => MessageBox.Show(text,"MyChat 1.4", MessageBoxButtons.YesNo,MessageBoxIcon.Question)==DialogResult.Yes;
    [STAThread] static void Main(string[] args){
        Application.EnableVisualStyles();
        bool remove=args.Length==1&&args[0]=="/uninstall";
        try{
            if (!Confirm(remove?"卸载 MyChat？保留个人资料与云端账号。":"将 MyChat 安装到当前用户目录并创建开始菜单快捷方式？\n\n"+Dir))return;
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
                MessageBox.Show("MyChat 已卸载。安装维护工具和用户资料保留在本机。","MyChat");
                return;
            }
            if(!String.Equals(Application.ExecutablePath,Tool,StringComparison.OrdinalIgnoreCase)) File.Copy(Application.ExecutablePath,Tool,true);
            using(var key=Registry.CurrentUser.CreateSubKey(Key)){
                key.SetValue("DisplayName","MyChat");
                key.SetValue("DisplayVersion","1.4.0");
                key.SetValue("DisplayIcon",Exe);
                key.SetValue("UninstallString","\""+Tool+"\" /uninstall");
            }
            dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            dynamic link=shell.CreateShortcut(Link);
            link.TargetPath=Exe;link.WorkingDirectory=Dir;link.IconLocation=Exe+",0";link.Save();
            if(Confirm("安装完成。现在打开 MyChat 吗？"))Process.Start(Exe);
        }catch(Exception ex){MessageBox.Show("请先关闭 MyChat 后重试。\n"+ex.Message,"MyChat",MessageBoxButtons.OK,MessageBoxIcon.Error);}
    }
}
