import { ProjectListPage } from './pages/ProjectListPage';
import { ProjectPage } from './pages/ProjectPage';
import { isPlainLeftClick, useRoute } from './router';

/** 应用壳：顶栏 + 路由（/ 项目列表；/projects/:id 项目页）。 */
export function App(): React.JSX.Element {
  const { route, navigate } = useRoute();

  return (
    <div className="app-shell">
      <header className="site-header">
        <div className="site-header-inner">
          <a
            href="/"
            className="brand"
            onClick={(event) => {
              if (isPlainLeftClick(event)) {
                event.preventDefault();
                navigate('/');
              }
            }}
          >
            <span className="brand-mark" aria-hidden="true">
              <i />
              <i />
              <i />
              <i />
            </span>
            <span className="brand-text">拼豆图纸生成器</span>
          </a>
          <span className="header-note">本地主机 · MARD 221 参考色卡 · 免登录</span>
        </div>
      </header>

      <main className="site-main">
        {route.name === 'list' && <ProjectListPage navigate={navigate} />}
        {route.name === 'project' && <ProjectPage id={route.id} navigate={navigate} />}
        {route.name === 'notFound' && (
          <div className="page">
            <div className="alert alert-error" role="alert">
              <strong>页面不存在：</strong>找不到路径 <code>{route.path}</code>。
              <div className="alert-actions">
                <a
                  href="/"
                  className="btn btn-small btn-primary"
                  onClick={(event) => {
                    if (isPlainLeftClick(event)) {
                      event.preventDefault();
                      navigate('/');
                    }
                  }}
                >
                  返回项目列表
                </a>
              </div>
            </div>
          </div>
        )}
      </main>

      <footer className="site-footer">
        <div className="site-footer-inner">
          <p>
            <strong>当前版本提供：</strong>静态 JPEG / PNG / WebP 图片入口（按内容识别；EXIF 方向归一；透明留空、半透明边按白底合成取色；坏图/伪装/动态/超限明确拒绝）· 首次失败保留“尚未生成”的可重试项目与失败原因 · 初始建议尺寸（长边 52 格 / 2.6 mm / 锁原图比例）· 尺寸与豆规格草稿（5 mm / 2.6 mm / 自定义毫米数、比例锁、按厘米或行列联动）· 唯一的“容易拼 ↔ 还原图片”有序抖动滑杆（0–100 整数，新项目默认 50；0 = 无抖动最近实色，100 = 最强 Bayer 8×8 有序散点混色；旧项目按原生成规则无抖动解释）· 重新生成（主机从保存的原图 + 草稿完整重算并原子替换，含抖动位置）· 单编辑者协作（同一项目同一时刻只有一位由主机认证的编辑者：新建并上传的会话自动持有，其余会话只读并可“取得编辑权”；结束编辑/关闭页面/连接断开立即释放，编辑连接异常失联约 60 秒自动回收；旧授权写入一律被主机拒绝）· 只读预览与图例。手改、导出等能力将在后续版本提供，当前界面只展示已实现的功能。
          </p>
          <p>
            所有图片处理与图纸数据都在本机主机完成，运行时不访问外部网络，无账号、无遥测。图纸、待应用草稿与颗粒数由主机 SQLite 持久化；浏览器仅显示主机返回的生效状态，调草稿不会自动重算或改动生效图。编辑占用与租约只保存在主机内存中，不落库、不写浏览器存储；主机重启后旧编辑凭据全部失效、不留下幽灵锁；编辑占用是防误覆盖的协作约定，不是账号权限系统。
          </p>
        </div>
      </footer>
    </div>
  );
}
