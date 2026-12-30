// C5, adapted from the R14 CoffeeTwin witness. No input automation or screen
// access. Only the evaluator receives the random answer and mouse events.
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

sealed class Canvas : Form {
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    readonly Rectangle marker;
    readonly StreamWriter log;
    bool hit;
    int presses;

    Canvas(string title, StreamWriter events) {
        log = events;
        Text = AccessibleName = title;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.None;
        AutoScaleMode = AutoScaleMode.None;
        ClientSize = new Size(480, 300);
        DoubleBuffered = true;
        BackColor = Color.White;
        var random = new Random();
        marker = new Rectangle(random.Next(50, 400), random.Next(50, 220), 30, 30);
        Shown += delegate { log.WriteLine("ready,{0},{1}", marker.X, marker.Y); };
        Paint += delegate(object sender, PaintEventArgs e) {
            e.Graphics.FillRectangle(hit ? Brushes.SeaGreen : Brushes.DarkOrange, marker);
        };
        MouseDown += delegate(object sender, MouseEventArgs e) {
            if (e.Button != MouseButtons.Left) return;
            ++presses;
            bool inside = marker.Contains(e.Location);
            log.WriteLine("down,{0},{1},{2},{3}", presses, e.X, e.Y, inside);
            if (inside) {
                hit = true;
                Invalidate(marker);
            }
        };
        MouseUp += delegate(object sender, MouseEventArgs e) {
            if (e.Button == MouseButtons.Left) log.WriteLine("up,{0},{1},{2}", presses, e.X, e.Y);
        };
        FormClosed += delegate { log.WriteLine("closed,{0},{1}", presses, hit); };
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length != 2 || !Path.IsPathRooted(args[0]) ||
            String.IsNullOrWhiteSpace(args[1]) || args[1].Length > 80) return 2;
        try {
            SetProcessDPIAware();
            using (var f = new FileStream(args[0], FileMode.CreateNew, FileAccess.Write, FileShare.Read))
            using (var events = new StreamWriter(f))
            using (var window = new Canvas(args[1], events))
            using (var timer = new Timer { Interval = 360000 }) {
                events.AutoFlush = true;
                timer.Tick += delegate { timer.Stop(); window.Close(); };
                timer.Start();
                Application.Run(window);
            }
            return 0;
        } catch (Exception) { return 1; }
    }
}
