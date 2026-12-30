// Local IPC only. The SSH process never acquires an interactive token.
// The scheduled desktop client has to match both this account and the selected login session.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class CoffeePipe {
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetNamedPipeClientProcessId(SafePipeHandle handle, out uint id);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetNamedPipeServerProcessId(SafePipeHandle handle, out uint id);

    [StructLayout(LayoutKind.Sequential)]
    struct Attributes {
        public int size;
        public IntPtr descriptor;
        public int inherit;
    }
    [DllImport("kernel32.dll",EntryPoint="CreateNamedPipeW",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern SafePipeHandle CreatePipe(string path,uint access,uint mode,uint instances,
        uint output,uint input,uint timeout,ref Attributes security);
    public static NamedPipeServerStream Listen(string name) {
        if(!System.Text.RegularExpressions.Regex.IsMatch(name,@"^[a-z0-9-]{1,75}$"))
            throw new ArgumentException("pipe name");
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true,false);
        acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,
            PipeAccessRights.FullControl,AccessControlType.Allow));
        // The SSH user itself can have a Network logon SID. Reject remote
        // transports at the pipe boundary, without denying that local user.
        var descriptor=GCHandle.Alloc(acl.GetSecurityDescriptorBinaryForm(),GCHandleType.Pinned);
        try {
            var attrs=new Attributes{size=Marshal.SizeOf(typeof(Attributes)),descriptor=descriptor.AddrOfPinnedObject()};
            const uint duplex=3, firstInstance=0x80000, overlapped=0x40000000, rejectRemote=8;
            var h=CreatePipe("\\\\.\\pipe\\"+name,duplex|firstInstance|overlapped,rejectRemote,1,32768,32768,0,ref attrs);
            if(h.IsInvalid)throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            try{return new NamedPipeServerStream(PipeDirection.InOut,true,false,h);}
            catch{h.Dispose();throw;}
        } finally {descriptor.Free();}
    }
    public static void Validate(NamedPipeServerStream pipe,int session,int timeout) {
        var conn=pipe.BeginWaitForConnection(null,null);
        if(!conn.AsyncWaitHandle.WaitOne(timeout))throw new TimeoutException();
        pipe.EndWaitForConnection(conn);
        uint pid;
        if(!GetNamedPipeClientProcessId(pipe.SafePipeHandle,out pid))throw new UnauthorizedAccessException();
        using(var client=Process.GetProcessById(checked((int)pid))) {
            if(client.SessionId!=session)throw new UnauthorizedAccessException();
        }
    }
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern IntPtr GetStdHandle(int type);
    static FileStream Input() {
        // Do not use the legacy console stream for a redirected SSH pipe.
        // The process owns STD_INPUT_HANDLE. Never close it through this wrapper.
        var stdin=new SafeFileHandle(GetStdHandle(-10),false);
        if(stdin.IsInvalid)throw new IOException("No SSH input stream");
        return new FileStream(stdin,FileAccess.Read,16384,false);
    }
    public static void Relay(NamedPipeServerStream pipe) {
        // No line parsing, shell interpolation or console encoding on the data path.
        var input=Input();
        var up=input.CopyToAsync(pipe,16384);
        var down=pipe.CopyToAsync(Console.OpenStandardOutput(),16384);
        Task.WaitAny(up,down);
    }
    static readonly Encoding Utf8 = new UTF8Encoding(false,true);
    public static string ReadCommand() {
        using(var input=Input())
        using(var data=new MemoryStream()) {
            var chunk=new byte[16384];
            int n;
            while((n=input.Read(chunk,0,chunk.Length))>0) {
                if(data.Length+n>2097154)throw new InvalidDataException();
                data.Write(chunk,0,n);
            }
            string line=Utf8.GetString(data.ToArray());
            if(line.EndsWith("\n"))line=line.Substring(0,line.Length-1);
            if(line.EndsWith("\r"))line=line.Substring(0,line.Length-1);
            if(line.Contains("\n")||line.Contains("\r"))throw new InvalidDataException();
            return line;
        }
    }
    public static string Digest(string value) {
        using(var hash=SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(Utf8.GetBytes(value))).Replace("-","").ToLowerInvariant();
    }
    // The per-session rendezvous accepts only a fresh route. Neither the
    // session token nor the request payload is sent through this listener.
    public static int Notify(string name,string route) {
        using(var p=new NamedPipeClientStream(".",name,PipeDirection.InOut,
                 PipeOptions.None,TokenImpersonationLevel.Identification)) {
            p.Connect(2500);
            uint pid;
            if(!GetNamedPipeServerProcessId(p.SafePipeHandle,out pid))throw new UnauthorizedAccessException();
            using(var parent=Process.GetProcessById(checked((int)pid))) {
                int login=parent.SessionId;
                byte[] data=Utf8.GetBytes(route);
                p.Write(data,0,data.Length);
                return login;
            }
        }
    }
    public static void Forward(NamedPipeServerStream listener,Process worker) {
        while(!worker.HasExited) {
            var wait=listener.BeginWaitForConnection(null,null);
            while(!wait.AsyncWaitHandle.WaitOne(250))if(worker.HasExited)return;
            listener.EndWaitForConnection(wait);
            try {
                var bytes=new byte[32];
                int offset=0;
                while(offset<bytes.Length) {
                    var read=listener.ReadAsync(bytes,offset,bytes.Length-offset);
                    if(!read.Wait(2500))throw new TimeoutException();
                    if(read.Result==0)break;
                    offset+=read.Result;
                }
                if(offset==32) {
                    var route=Encoding.ASCII.GetString(bytes);
                    if(System.Text.RegularExpressions.Regex.IsMatch(route,"^[a-f0-9]{32}$"))
                        worker.StandardInput.WriteLine(route);
                }
            } finally {listener.Disconnect();}
        }
    }
    public static void Exchange(NamedPipeServerStream pipe,string request) {
        byte[] bytes=Utf8.GetBytes(request+"\n");
        pipe.Write(bytes,0,bytes.Length);
        var output=Console.OpenStandardOutput();
        var chunk=new byte[16384];
        int size=0;
        for(;;) {
            int n=pipe.Read(chunk,0,chunk.Length);
            if(n==0||size+n>50331650)throw new InvalidDataException();
            size+=n;
            output.Write(chunk,0,n);
            if(chunk[n-1]=='\n')return;
        }
    }
}
