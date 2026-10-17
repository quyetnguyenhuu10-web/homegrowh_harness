import { Icon } from "../../icons.js"

/** Present supplied read arguments only; tool success and file contents are not UI inputs. */
export function read(path?: string, offset?: number, limit?: number) {
  return <section className="tool-row read-tool">
    <div className="tool-header read-tool__header">
      <span className="tool-indicator" data-tool-icon="book-open"><Icon name="book-open" size={15}/></span>
      <div className="tool-heading read-tool__heading">
        <span className="tool-title read-tool__name">Read</span>
        {path !== undefined && <span className="tool-subject read-tool__path" title={path}>{path}</span>}
        {(offset !== undefined || limit !== undefined) && <span className="read-tool__range">
          {offset !== undefined && <span>offset: {offset}</span>}
          {limit !== undefined && <span>limit: {limit}</span>}
        </span>}
      </div>
    </div>
  </section>
}
