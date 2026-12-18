using System;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

sealed class Updater {
    const string Package="MyChat-Setup-x64.exe";
    byte[] cached;
    string ready;
    bool busy;

    static void Verify(byte[] bytes,byte[] signature,string version){
        using(var rsa=RSA.Create())
        using(var stream=typeof(Updater).Assembly.GetManifestResourceStream("update.modulus"))
        using(var reader=new BinaryReader(stream))
        using(var payload=new MemoryStream()){
            rsa.ImportParameters(new RSAParameters{Modulus=reader.ReadBytes((int)stream.Length),Exponent=new byte[]{1,0,1}});
            byte[] prefix=Encoding.UTF8.GetBytes(version+"\n"+Package+"\n");
            payload.Write(prefix,0,prefix.Length);
            payload.Write(bytes,0,bytes.Length);
            if(!rsa.VerifyData(payload.ToArray(),signature,HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1))
                throw new InvalidDataException();
        }
    }

    public async Task<string> Request(string home,string version,bool install){
        if(busy)return null;
        busy=true;
        try{
            if(!Version.TryParse(version,out var v)||v.ToString(3)!=version||
               v<=typeof(Updater).Assembly.GetName().Version)return "failed";
            if(!install){
                if(ready!=version){
                    using(var http=new HttpClient(new HttpClientHandler{AllowAutoRedirect=false,UseCookies=false})){
                        http.Timeout=TimeSpan.FromSeconds(60);
                        http.MaxResponseContentBufferSize=64*1024*1024;
                        var url=home+"downloads/"+Package;
                        var sig=await http.GetByteArrayAsync(url+".sig");
                        var data=await http.GetByteArrayAsync(url);
                        Verify(data,sig,version);
                        cached=data;
                        ready=version;
                    }
                }
                return "ready";
            }
            if(ready!=version||cached==null)return "failed";
            string folder=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"MyChat","Updates");
            Directory.CreateDirectory(folder);
            string exe=Path.Combine(folder,Guid.NewGuid().ToString("N")+".exe");
            using(var output=new FileStream(exe,FileMode.CreateNew,FileAccess.Write,FileShare.None))
                output.Write(cached,0,cached.Length);
            using(var guard=File.Open(exe,FileMode.Open,FileAccess.Read,FileShare.Read)){
                using(var sha=SHA256.Create()){
                    if(!System.Linq.Enumerable.SequenceEqual(sha.ComputeHash(cached),sha.ComputeHash(guard)))throw new InvalidDataException();
                }
                var start=new ProcessStartInfo(exe,"/update "+Process.GetCurrentProcess().Id){
                    UseShellExecute=false,WorkingDirectory=folder
                };
                using(var signal=new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.AutoReset,
                        "MyChatUpdate-"+Path.GetFileNameWithoutExtension(exe)))
                using(var child=Process.Start(start)){
                    if(child==null||!await Task.Run(()=>signal.WaitOne(15000)))throw new IOException();
                }
            }
            Application.Exit();
            return null;
        }catch{return install?"installError":"failed";}
        finally{busy=false;}
    }
}
