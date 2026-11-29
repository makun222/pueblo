需要重新规划一下todo-list
面向的场景：前期开发了workflow特性，旨在将复杂任务制作成工作流，但效果不佳未投入使用，相关功能入口都已关闭。
但前端仍保留todolist（Historical Tasks）侧边栏，需要重新规划这个栏目的用处。
建议：1.option1：仍展示复杂任务的todo和执行情况，需要为这些信息寻找来源，比如Task-manifest。
2.option2:如果当前llm未对复杂任务进行规划，则将该侧边栏变成用户自输入的任务列表，需考虑‘a.任务输入及保存。b.任务启动方式，如用户通过在对话中指定任务id或名称，交由当前agent执行.’
如果选择这个option，需要考虑与instant notes的关系。
