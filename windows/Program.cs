using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

sealed class MyChatWindow : Form
{
    private const string Base = ServerUrl.Home;
    private WebView2 view;
    private readonly Updater updater=new Updater();
    private bool selecting;
    private static bool Home(string url) => Trusted(url) && new Uri(url).Scheme=="https" && new Uri(url).AbsolutePath=="/";
    private async void OnMessage(object sender,CoreWebView2WebMessageReceivedEventArgs ev){
        if(selecting||!Home(ev.Source)||!Home(view.Source.AbsoluteUri))return;
        string command;
        try{command=ev.TryGetWebMessageAsString();}catch{return;}
        if(command!=null && System.Text.RegularExpressions.Regex.IsMatch(command,@"\A(prepareUpdate|installUpdate):[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z")){
            var version=command.Split(':')[1];
            bool install=command.StartsWith("installUpdate:");
            if(install&&!ContainsFocus)return;
            string state=await updater.Request(Base,version,install);
            if(state!=null&&!IsDisposed&&!view.IsDisposed&&Home(view.Source.AbsoluteUri)){
                try{await view.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('mychat-update',{detail:{version:'"+version+"',state:'"+state+"'}}))");}
                catch(InvalidOperationException){}
            }
            return;
        }
        if(command==null||!command.StartsWith("capture:")||!Guid.TryParseExact(command.Substring(8),"D",out var id))return;
        selecting=true;
        string image="";
        bool failed=false;
        try{
            if(ContainsFocus && WindowState!=FormWindowState.Minimized){
                using(var picker=new RegionPicker()){
                    if(picker.ShowDialog(this)==DialogResult.OK)image=picker.DataUrl;
                }
            }
        }catch{failed=true;}
        finally{selecting=false;}
        if(IsDisposed||view.IsDisposed||!Home(view.Source.AbsoluteUri))return;
        // Only the parsed GUID and local PNG base64 enter this script.
        try{
            await view.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('mychat-capture',{detail:{id:'"+id+"',dataURL:'"+image+"',error:"+(failed?"true":"false")+"}}))");
        }catch(InvalidOperationException){}
    }
    private Button retry = new Button { Text="重新连接 MyChat", Dock=DockStyle.Fill, Visible=false };
    private static bool Trusted(string s)
    {
        if (s.StartsWith("blob:", StringComparison.Ordinal)) s=s.Substring(5);
        return Uri.TryCreate(s,UriKind.Absolute,out var u) && u.GetLeftPart(UriPartial.Authority)+"/"==Base && u.UserInfo=="";
    }
    MyChatWindow()
    {
        Text="MyChat"; StartPosition=FormStartPosition.CenterScreen;
        MinimumSize=new Size(860,610); ClientSize=new Size(1120,780); AutoScaleMode=AutoScaleMode.Dpi;
        Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        var menu=new MenuStrip();
        var chat=new ToolStripMenuItem("聊天(&C)");
        var options=new ToolStripMenuItem("设置(&S)");
        void Add(ToolStripMenuItem group,string label,Keys key,string command){
            var entry=new ToolStripMenuItem(label,null,(s,e)=>{
                if(view?.CoreWebView2!=null && Trusted(view.Source.AbsoluteUri))
                    view.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('mychat',{detail:'"+command+"'}))");
            });
            entry.ShortcutKeys=key;group.DropDownItems.Add(entry);
        }
        Add(chat,"添加好友",Keys.Control|Keys.D,"addFriend");
        Add(chat,"发起聊天",Keys.Control|Keys.N,"new");
        Add(chat,"截图",Keys.Control|Keys.Shift|Keys.A,"capture");
        Add(chat,"搜索",Keys.Control|Keys.F,"search");
        Add(options,"个人信息",Keys.None,"profile");
        Add(options,"设置",Keys.Control|Keys.Oemcomma,"settings");
        Add(options,"检查更新",Keys.None,"checkUpdates");
        Add(options,"退出登录",Keys.None,"logout");
        menu.Items.Add(chat); menu.Items.Add(options); MainMenuStrip=menu;
        view=new WebView2{Dock=DockStyle.Fill};
        Controls.Add(view);Controls.Add(retry);Controls.Add(menu);
        retry.Click+=(s,e)=>{retry.Visible=false;view.Visible=true;view.CoreWebView2.Navigate(Base);};
        Shown+=async (s,e)=>{
            try{
                var data=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"MyChat","WebData");
                var env=await CoreWebView2Environment.CreateAsync(null,data);
                await view.EnsureCoreWebView2Async(env);
                var core=view.CoreWebView2;
                core.Settings.AreHostObjectsAllowed=false;
                core.Settings.UserAgent+=" MyChatWindows/"+typeof(MyChatWindow).Assembly.GetName().Version.ToString(3);
                core.Settings.IsWebMessageEnabled=true;
                core.WebMessageReceived+=OnMessage;
                core.Settings.IsPasswordAutosaveEnabled=false;
                core.Settings.AreDevToolsEnabled=false;
                core.NewWindowRequested+=(sender,ev)=>ev.Handled=true;
                core.NavigationStarting+=(sender,ev)=>{if(!Home(ev.Uri)&&!(Trusted(ev.Uri)&&(ev.Uri.StartsWith("blob:")||new Uri(ev.Uri).AbsolutePath.StartsWith("/downloads/"))))ev.Cancel=true;};
                core.PermissionRequested+=(sender,ev)=>{if(!Trusted(ev.Uri))ev.State=CoreWebView2PermissionState.Deny;};
                core.NavigationCompleted+=(sender,ev)=>{
                    if(!ev.IsSuccess && ev.WebErrorStatus!=CoreWebView2WebErrorStatus.OperationCanceled){
                        view.Visible=false;retry.Visible=true;
                    }
                };
                core.DocumentTitleChanged+=(sender,ev)=>Text=core.DocumentTitle;
                core.Navigate(Base);
            }catch(WebView2RuntimeNotFoundException){
                if(MessageBox.Show("需要 Microsoft Edge WebView2 运行时。打开微软官方下载页吗？","MyChat",MessageBoxButtons.YesNo)==DialogResult.Yes)
                    Process.Start("https://developer.microsoft.com/microsoft-edge/webview2/");
                Close();
            }catch(Exception ex){MessageBox.Show(ex.Message,"无法启动 MyChat");Close();}
        };
    }
    [STAThread] static void Main(){
        Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);Application.Run(new MyChatWindow());
    }
}
