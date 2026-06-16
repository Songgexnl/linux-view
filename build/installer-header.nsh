; ============ 在最早期就注入进程关闭逻辑 ============
; 这段代码在 NSIS 脚本最开头执行，比 electron-builder 的 .onInit 还早
; 使用现代 UI 的 Page 回调在第一个页面显示前执行

; 重定义 .onInit 来插入我们的逻辑（调用完 taskkill 后再调用原始逻辑）
; 注意：这里用宏保存原始 .onInit 的引用
!ifndef __LINUXVIEW_KILLER__
!define __LINUXVIEW_KILLER__

; 在 .onInit 函数最开头插入杀进程代码
; electron-builder 的 .onInit 中使用 !insertmacro customInit，所以 customInit 里的代码会先执行
; 但如果 customInit 不生效，我们在这里直接用 callback

!macro __linuxview_kill_process__
  nsExec::ExecToStack 'taskkill /F /IM "LinuxView.exe" /T'
  Pop $0
  Sleep 3000
!macroend

!endif
