using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using static NativeStrings;

sealed class MyChatWindow : Form
{
    private const string Base = ServerUrl.Home;
    private readonly string startUrl;
    private readonly MyChatWindow main;
    private readonly Dictionary<string,MyChatWindow> chats=new Dictionary<string,MyChatWindow>();
    private WebView2 view;
    private readonly Updater updater=new Updater();
    private bool selecting;
    private static bool Home(string url) => Trusted(url) && new Uri(url).Scheme=="https" && new Uri(url).AbsolutePath=="/";
    [DllImport("user32.dll")]
    private static extern bool RegisterHotKey(IntPtr window,int id,uint modifiers,Keys key);
    [DllImport("user32.dll")]
    private static extern bool UnregisterHotKey(IntPtr window,int id);
    private readonly List<int> hotKeys=new List<int>();
    protected override void OnHandleCreated(EventArgs e){
        base.OnHandleCreated(e);
        if(this!=main)return;
        const uint controlAltNoRepeat=0x0002|0x0001|0x4000;
        foreach(Keys key in new[]{Keys.M,Keys.F,Keys.J,Keys.O}){
            if(RegisterHotKey(Handle,(int)key,controlAltNoRepeat,key))hotKeys.Add((int)key);
        }
    }
    protected override void OnHandleDestroyed(EventArgs e){
        foreach(var id in hotKeys)UnregisterHotKey(Handle,id);
        hotKeys.Clear();
        base.OnHandleDestroyed(e);
    }
    protected override void WndProc(ref Message message){
        const int WM_HOTKEY=0x0312;
        if(message.Msg==WM_HOTKEY&&hotKeys.Contains(message.WParam.ToInt32())){
            var key=(Keys)message.WParam.ToInt32();
            var target=key==Keys.J||key==Keys.O?(ActiveForm as MyChatWindow??this):this;
            target.ActivateChat(key==Keys.J?"capture":key==Keys.O?"openChatWindow":key==Keys.F?"search":"focusChat");
            return;
        }
        base.WndProc(ref message);
    }
    private void ActivateChat(string command){
        if(selecting||!Enabled)return;
        if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;
        Activate();
        view.Focus();
        Dispatch(command);
    }
    private void Dispatch(string command){
        if(view?.CoreWebView2!=null&&view.Source!=null&&Home(view.Source.AbsoluteUri))
            view.CoreWebView2.ExecuteScriptAsync("window.dispatchEvent(new CustomEvent('mychat',{detail:'"+command+"'}))");
    }
    private void OpenChat(string id){
        if(chats.TryGetValue(id,out var existing)){
            existing.ActivateChat("focusChatWindow");
            return;
        }
        var child=new MyChatWindow(this,id);
        chats.Add(id,child);
        child.FormClosed+=(s,e)=>chats.Remove(id);
        child.Show();
    }
    private async void OnMessage(object sender,CoreWebView2WebMessageReceivedEventArgs ev){
        if(selecting||!Home(ev.Source)||!Home(view.Source.AbsoluteUri))return;
        string command;
        try{command=ev.TryGetWebMessageAsString();}catch{return;}
        if(command!=null&&System.Text.RegularExpressions.Regex.IsMatch(command,@"\AopenChatWindow:c_[a-zA-Z0-9_-]{32}\z")){
            if(ContainsFocus)main.OpenChat(command.Split(':')[1]);
            return;
        }
        if(command!=null && System.Text.RegularExpressions.Regex.IsMatch(command,@"\A(prepareUpdate|installUpdate):[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z")){
            if(this!=main)return;
            var version=command.Split(':')[1];
            bool install=command.StartsWith("installUpdate:");
            if(install&&!ContainsFocus)return;
            string state=install&&chats.Count>0?"windowsOpen":await updater.Request(Base,version,install);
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
    private Button retry = new Button { Text=Get("reconnect"), Dock=DockStyle.Fill, Visible=false };
    private static bool Trusted(string s)
    {
        if (s.StartsWith("blob:", StringComparison.Ordinal)) s=s.Substring(5);
        return Uri.TryCreate(s,UriKind.Absolute,out var u) && u.GetLeftPart(UriPartial.Authority)+"/"==Base && u.UserInfo=="";
    }
    MyChatWindow(MyChatWindow owner=null,string id=null)
    {
        main=owner??this;
        startUrl=id==null?Base:Base+"#chat="+id;
        Text="MyChat"; StartPosition=FormStartPosition.CenterScreen;
        MinimumSize=id==null?new Size(860,610):new Size(450,500);
        ClientSize=id==null?new Size(1120,780):new Size(690,720);
        AutoScaleMode=AutoScaleMode.Dpi;
        Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        var menu=new MenuStrip();
        var chat=new ToolStripMenuItem(Get("menu.chat"));
        var options=new ToolStripMenuItem(Get("menu.options"));
        void Add(ToolStripMenuItem group,string label,Keys key,string command){
            var entry=new ToolStripMenuItem(label,null,(s,e)=>Dispatch(command));
            entry.ShortcutKeys=key;group.DropDownItems.Add(entry);
        }
        Add(chat,Get("menu.addFriend"),Keys.Control|Keys.D,"addFriend");
        Add(chat,Get("menu.newChat"),Keys.Control|Keys.N,"new");
        Add(chat,Get("menu.openChatWindow"),Keys.Control|Keys.Alt|Keys.O,"openChatWindow");
        chat.DropDownItems.Add(new ToolStripMenuItem(Get("menu.showMain"),null,(s,e)=>main.ActivateChat("focusChat")){ShortcutKeys=Keys.Control|Keys.Alt|Keys.M});
        Add(chat,Get("menu.capture"),Keys.Control|Keys.Shift|Keys.A,"capture");
        Add(chat,Get("menu.search"),Keys.Control|Keys.F,"search");
        Add(options,Get("menu.profile"),Keys.None,"profile");
        Add(options,Get("menu.settings"),Keys.Control|Keys.Oemcomma,"settings");
        Add(options,Get("menu.checkUpdates"),Keys.None,"checkUpdates");
        Add(options,Get("menu.logout"),Keys.None,"logout");
        menu.Items.Add(chat); menu.Items.Add(options); MainMenuStrip=menu;
        view=new WebView2{Dock=DockStyle.Fill};
        Controls.Add(view);Controls.Add(retry);Controls.Add(menu);
        retry.Click+=(s,e)=>{retry.Visible=false;view.Visible=true;view.CoreWebView2.Navigate(startUrl);};
        Shown+=async (s,e)=>{
            try{
                var env=this==main
                    ?await CoreWebView2Environment.CreateAsync(null,Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"MyChat","WebData"),
                        new CoreWebView2EnvironmentOptions { Language=Get("webViewLanguage") })
                    :main.view.CoreWebView2.Environment;
                if(IsDisposed)return;
                await view.EnsureCoreWebView2Async(env);
                if(IsDisposed)return;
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
                core.Navigate(startUrl);
            }catch(WebView2RuntimeNotFoundException){
                if(MessageBox.Show(Get("requireWebView"),"MyChat",MessageBoxButtons.YesNo)==DialogResult.Yes)
                    Process.Start("https://developer.microsoft.com/microsoft-edge/webview2/");
                Close();
            }catch(Exception ex){if(!IsDisposed){MessageBox.Show(ex.Message,Get("startFailed"));Close();}}
        };
    }
    [STAThread] static void Main(){
        Application.EnableVisualStyles();Application.SetCompatibleTextRenderingDefault(false);Application.Run(new MyChatWindow());
    }
}
