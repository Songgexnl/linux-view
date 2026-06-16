; ============ 强制关闭 LinuxView（安装/卸载均生效）============
; 用 wmic 枚举所有进程，匹配名称含 LinuxView 的统统杀掉（兼容各种命名）

!macro KillLinuxView
  ; 1) 标准 taskkill 多次尝试（精确名 + 通配符）
  nsExec::ExecToStack 'taskkill /F /IM "LinuxView.exe" /T'
  Pop $0
  Sleep 800
  nsExec::ExecToStack 'taskkill /F /IM "LinuxView 桌面应用.exe" /T'
  Pop $0
  Sleep 800
  nsExec::ExecToStack 'taskkill /F /IM "LinuxView Setup.exe" /T'
  Pop $0
  Sleep 800

  ; 2) 用 wmic 强力枚举所有进程，名称含 LinuxView 全部结束（最稳）
  ;    /node:localhost 强制本机
  nsExec::ExecToStack 'wmic process where "name like '%LinuxView%'" call terminate'
  Pop $0
  Sleep 800
  nsExec::ExecToStack 'wmic process where "name like '%linuxview%'" call terminate'
  Pop $0
  Sleep 1000

  ; 3) 通配符 taskkill 兜底
  nsExec::ExecToStack 'taskkill /F /IM "*LinuxView*.exe" /T'
  Pop $0
  Sleep 1000

  ; 4) 残留 electron.exe（开发模式）
  nsExec::ExecToStack 'taskkill /F /IM "electron.exe" /T'
  Pop $0
  Sleep 1000
!macroend

; 安装初始化时杀进程
!macro customInit
  !insertmacro KillLinuxView
  Sleep 2000
!macroend

; 即将复制文件前再次确保进程已关闭（兜底）
!macro customInstall
  !insertmacro KillLinuxView
  Sleep 2000
!macroend

; 卸载时杀进程
!macro customUnInit
  !insertmacro KillLinuxView
  Sleep 2000
!macroend
