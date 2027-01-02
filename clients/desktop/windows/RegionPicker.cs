using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Windows.Forms;

sealed class RegionPicker : Form {
    private readonly Bitmap desktop;
    private Point anchor;
    private bool dragging;
    private Rectangle selection;
    public string DataUrl { get; private set; }
    public RegionPicker(){
        var bounds=SystemInformation.VirtualScreen;
        FormBorderStyle=FormBorderStyle.None;
        StartPosition=FormStartPosition.Manual;
        AutoScaleMode=AutoScaleMode.None;
        Bounds=bounds;
        DoubleBuffered=true;
        ShowInTaskbar=false;
        TopMost=true;
        Cursor=Cursors.Cross;
        desktop=new Bitmap(bounds.Width,bounds.Height,PixelFormat.Format24bppRgb);
        try{
            using(var g=Graphics.FromImage(desktop))
                g.CopyFromScreen(bounds.Location,Point.Empty,bounds.Size);
        }catch{desktop.Dispose();throw;}
        KeyDown+=(s,e)=>{if(e.KeyCode==Keys.Escape)DialogResult=DialogResult.Cancel;};
        Deactivate+=(s,e)=>{if(Visible&&DialogResult==DialogResult.None)DialogResult=DialogResult.Cancel;};
        MouseDown+=(s,e)=>{
            if(e.Button!=MouseButtons.Left){DialogResult=DialogResult.Cancel;return;}
            anchor=e.Location;dragging=true;Capture=true;
        };
        MouseMove+=(s,e)=>{if(dragging){SelectArea(e.Location);Invalidate();}};
        MouseUp+=(s,e)=>{
            if(!dragging)return;
            dragging=false;Capture=false;
            SelectArea(e.Location);
            if(selection.Width<2||selection.Height<2){Invalidate();return;}
            try{
                using(var part=desktop.Clone(selection,desktop.PixelFormat))
                using(var stream=new MemoryStream()){
                    part.Save(stream,ImageFormat.Png);
                    if(stream.Length>10*1024*1024){
                        MessageBox.Show(NativeStrings.Get("capture.tooLarge"),"MyChat");
                        DialogResult=DialogResult.Cancel;return;
                    }
                    DataUrl="data:image/png;base64,"+Convert.ToBase64String(stream.ToArray());
                }
                DialogResult=DialogResult.OK;
            }catch{DialogResult=DialogResult.Cancel;}
        };
    }
    private void SelectArea(Point p){
        selection=Rectangle.Intersect(new Rectangle(Point.Empty,desktop.Size),
            Rectangle.FromLTRB(Math.Min(p.X,anchor.X),Math.Min(p.Y,anchor.Y),Math.Max(p.X,anchor.X),Math.Max(p.Y,anchor.Y)));
    }
    protected override void OnPaint(PaintEventArgs e){
        var g=e.Graphics;
        g.DrawImageUnscaled(desktop,0,0);
        using(var shade=new SolidBrush(Color.FromArgb(105,Color.Black)))g.FillRectangle(shade,ClientRectangle);
        if(selection.Width>0&&selection.Height>0){
            g.DrawImage(desktop,selection,selection,GraphicsUnit.Pixel);
            using(var pen=new Pen(Color.SpringGreen,2))g.DrawRectangle(pen,selection);
        }else{
            var area=RectangleToClient(Screen.FromPoint(Cursor.Position).Bounds);
            TextRenderer.DrawText(g,NativeStrings.Get("capture.hint"),SystemFonts.MessageBoxFont,area,Color.White,
                TextFormatFlags.HorizontalCenter|TextFormatFlags.VerticalCenter|TextFormatFlags.SingleLine);
        }
    }
    protected override void Dispose(bool disposing){
        if(disposing)desktop?.Dispose();
        base.Dispose(disposing);
    }
}
